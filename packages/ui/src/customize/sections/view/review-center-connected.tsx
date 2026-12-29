'use client';

import { useReviewNeeds, useReviewSessionSummary } from '../../../internal/hooks/use-review-session-summary';
import { GrantRequestsSection } from '../../../access/grant-requests/grant-requests-section';
import { JoinRequestsSection } from '../../../access/join-requests/join-requests-section';
import { AutoDismissRow } from '../../../workspace/review/auto-dismiss-row';
import { useTranslations } from '../../../i18n';
/**
 * Review Center wired to live data: fetches the project's review items, maps the
 * API rows into the inbox view model, and routes the inbox's actions to the right
 * backend flow. Native items go through the `/act` and `/bulk` mutations; adapted
 * items act through THEIR OWN source flow — a Change Request ships via merge,
 * is dismissed via close, and "request changes" persists the feedback + delivers
 * it to the change's agent (the review `/act` endpoint 409s on adapted ids by
 * design). Connector approvals (`call:`) open the shared full-parameter review
 * component. That component resolves one exact call through `resolveApproval`.
 * The presentational inbox (review-center.tsx) is shared with the mock
 * prototype.
 */

import { errorToast, infoToast, successToast, undoToast } from '../../../primitives/toast';
import { useProjectContext } from '../../../files/project/context';
import { useChangeRequestRecovery } from '../../../files/project/hooks/use-change-request-recovery';
import {
  invalidateAfterChangeRequestWrite,
  useMergeChangeRequest,
  usePrefetchChangeRequest,
  useReopenChangeRequest,
  useRequestChangesOnChangeRequest,
} from '../../../files/project/hooks/use-change-requests';
import { fetchChangeRequest, performMerge } from '../../../files/project/api/change-requests';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { useSettingsPanelStore } from '../../../internal/stores/settings-panel-store';
import {
  type ChangeRequestDismissInput,
  type ReviewSegment,
  type ReviewVerdict,
  changeRequestControlsFrom,
  closeChangeRequest,
  listProjectSessions,
  listReviewItems,
  PROJECT_SESSION_NAME_LOOKUP_LIMIT,
  REVIEW_CONTROL_ACTIONS,
  replyToChangeRequest,
  isSuggestionReviewStale,
  reviewVerdictAllowed,
  setChangeRequestRisk,
} from '@kortix/sdk';
import { clearStartStash, contract, qk, reviewItemsOf, useFeatureFlag, useGrantRequests, useNeedsYou, useSessionAsks } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useUiRouter, useUiSearchParams, useUiViewerId } from '../../../providers/ui-provider';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  invalidateReviewInbox,
  useActReviewItem,
  useBulkActReviewItems,
  useResolveReviewApproval,
  useReviewItemById,
  useReviewItems,
  withFreshApprovalDetail,
} from '../../../files/project/hooks/use-review-items';
import { mapApiReviewItem } from '../../../workspace/review/map';
import {
  connectorCallId,
  crChangeRequestId,
  isApprovalExpiredError,
  itemDeepLink,
} from '../../../workspace/review/review-actions';
import { DECK_KINDS, isAskLink } from '../../../session/prompts/ask-deck-model';
import { ReviewCenter } from '../../../workspace/review/review-center';
import { readMergeError, isStillMerging } from '../../../files/project/merge-failure';
import {
  useMergeFeedback,
  useUndoMerge,
  waitForChangeRequest,
} from '../../../files/project/merge-feedback';

const AskDeck = lazy(() =>
  import('../../../session/prompts/ask-deck').then((mod) => ({ default: mod.AskDeck })),
);
import { REVIEW_VERDICT_ANNOUNCED } from '../../../workspace/review/review-reducer';
import type { ReviewedAccept } from '../../../workspace/review/types';
import type { AllReviewItems } from '../../../workspace/review/review-center';
import { ACCESS_REQUEST_PREFIX, accessRequestRows, feedRequestRows, isRequestId, JOIN_REQUEST_PREFIX } from './access-request-rows';

/** Pages a bulk action reads at most (200 items each): a bound on a runaway walk. */
const READ_ALL_MAX_PAGES = 20;

/**
 * How many session deep links the inbox warms up front. A page holds up to 50
 * items, and each prefetch is a real dynamic RSC render. Eight covers the rows
 * a user can see and click without scrolling.
 */
const PREFETCH_LIMIT = 8;

/** A handler that ignores the inbox's verdict callbacks: a toast's retry reports for itself. */
const noop = () => undefined;

export function ReviewCenterConnected({ projectName }: { projectName: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tUndo = useTranslations('hardcodedUi.reviewUndo');
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';
  // Which verdicts this viewer gets (KRTX-1720): the leaves each verdict's
  // route asserts, mapped once in `@kortix/sdk` for web and mobile. A read-only
  // role still sees the inbox, with no verdict control. The inbox stays live
  // for every viewer: an unresolved probe offers no verdict.
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const deckFlag = useFeatureFlag(projectId, 'review_swipe');
  const deckEnabled = deckFlag.enabled;
  // What agents ask is in the same list as the reviews. An answered ask leaves
  // it at once: the card holds the answer for its 5 s Undo window.
  const asks = useSessionAsks(projectId, { enabled: Boolean(projectId) });
  const [hiddenAskIds, setHiddenAskIds] = useState<ReadonlySet<string>>(() => new Set());
  const openAsks = useMemo(
    () => (asks.data?.asks ?? []).filter((ask) => DECK_KINDS.has(ask.kind) && !hiddenAskIds.has(ask.id)),
    [asks.data, hiddenAskIds],
  );
  // Requests no session carries, from the one needs-you list: access a person or an
  // agent asks for, and people asking to join. An older API lists access requests alone.
  const tGrant = useTranslations('grantRequests');
  const viewerId = useUiViewerId();
  const requests = useGrantRequests(projectId);
  const feed = useNeedsYou(projectId);
  const accessRequests = useMemo(() => {
    const named = accessRequestRows(requests.data?.requests ?? [], viewerId, (key, values) => tGrant(key as never, values as never));
    return feed.data ? feedRequestRows(feed.data, named) : named;
  }, [requests.data, feed.data, viewerId, tGrant]);
  const qc = useQueryClient();
  const router = useUiRouter();
  const closeCustomize = useSettingsPanelStore((s) => s.close);
  // The segment is a server filter: each one is its own paged read (KRTX-2316).
  const [segment, setSegment] = useState<ReviewSegment>('needs_you');
  const {
    data,
    isLoading,
    isFetching,
    isFetched,
    isError,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  } = useReviewItems(segment);
  const rows = useMemo(() => reviewItemsOf(data), [data]);
  // Every page's low-risk total, from the first page's answer (Needs you only).
  const lowRiskReadyTotal = segment === 'needs_you' ? data?.pages[0]?.low_risk_ready_total : undefined;
  // A link names one item (`?id=cr:…` from a session's change list). It may be
  // in another segment or past the loaded pages: read it by id.
  const search = useUiSearchParams();
  const idParam = search?.get('id') ?? null;
  // An ask (`?id=question:…`) and an access request are not review items: they have no by-id read.
  const askParam = isAskLink(idParam) ? idParam : null;
  const requestLinked = isRequestId(idParam);
  const itemParam = askParam || requestLinked ? null : idParam;
  // The card loads with the first ask or ask link, then stays: a staged answer outlives the list.
  const askWanted = Boolean(askParam) || openAsks.length > 0 || accessRequests.length > 0;
  const [askUsed, setAskUsed] = useState(askWanted);
  if (askWanted && !askUsed) setAskUsed(true);
  const linkedMissing = Boolean(
    itemParam && isFetched && !rows.some((row) => row.review_item_id === itemParam),
  );
  // An opened connector approval is read by id too, even when it is on the
  // page: that read loads its content once (a legacy row's draft or pull
  // request). The list item shows until it answers, then its detail swaps in.
  const openedCall = Boolean(itemParam?.startsWith('call:'));
  const linked = useReviewItemById(projectId, itemParam, linkedMissing || openedCall);
  // The open item can leave its list between two reads: it stays on screen, with
  // a note being typed, until the read by id answers.
  const listed = itemParam ? rows.find((row) => row.review_item_id === itemParam) : undefined;
  const [kept, setKept] = useState(listed);
  if (listed && listed !== kept) setKept(listed);
  const lastSeen = !linked.isError && kept?.review_item_id === itemParam ? kept : undefined;
  const linkedRow = linkedMissing ? (linked.data ?? lastSeen) : undefined;
  const act = useActReviewItem();
  const bulk = useBulkActReviewItems();
  const resolve = useResolveReviewApproval();
  const merge = useMergeChangeRequest();
  const reopen = useReopenChangeRequest();
  const requestChanges = useRequestChangesOnChangeRequest();
  const { startRecovery, startingCrId } = useChangeRequestRecovery();
  const mergeFeedback = useMergeFeedback();
  const undo = useUndoMerge({ onChanged: () => invalidateReviewInbox(qc, projectId) });

  // Session names for the per-session filter + group headers (sessionId → label).
  // Also names the originating session in each approval's description.
  const { data: sessions } = useQuery({
    queryKey: qk.project.sessions(projectId),
    queryFn: () => listProjectSessions(projectId, { limit: PROJECT_SESSION_NAME_LOOKUP_LIMIT }),
    enabled: !!projectId,
    ...contract('inventory'),
  });
  const sessionLabels = useMemo(() => {
    const m: Record<string, string> = {};
    for (const s of sessions ?? []) {
      if (s.name) m[s.session_id] = s.name;
    }
    // The row names its own session: it reaches past the sessions listed here.
    for (const row of linkedRow ? [...rows, linkedRow] : rows) {
      if (row.origin_session_id && row.origin_session_title) m[row.origin_session_id] = row.origin_session_title;
    }
    return m;
  }, [sessions, rows, linkedRow]);

  const items = useMemo(
    () =>
      withFreshApprovalDetail(linkedRow ? [...rows, linkedRow] : rows, linked.data).map((row) =>
        mapApiReviewItem(row, projectName, sessionLabels),
      ),
    [rows, linkedRow, linked.data, projectName, sessionLabels],
  );

  // The inbox's "Open session" and "See it in the session" controls are buttons
  // inside the presentational inbox, which is shared with the mock prototype and
  // takes an opaque `onOpenSession`. They therefore cannot be anchors from here.
  // Warm the sessions they can reach so the click is served from the segment
  // cache instead of running the RSC fetch cold.
  //
  // Capped, and keyed by the hrefs rather than by `items`. Two reasons, both
  // measured against how this screen actually behaves:
  //  - `/workspaces/[id]/sessions/[sessionId]` has a `loading.tsx`, so each
  //    prefetch is a real dynamic RSC render on the server, not a no-op.
  //  - `useReviewItems` polls on an 8s `refetchInterval`, so `items` takes a new
  //    identity on every material change. Depending on it re-fired the whole
  //    batch every poll; an inbox with dozens of reviewed sessions turned that
  //    into a standing background load.
  // The join key changes only when the actual destination set changes, and the
  // cap keeps the burst bounded to what a user can plausibly click next.
  const warmHrefs = useMemo(() => {
    const seen = new Set<string>();
    for (const item of items) {
      const href = itemDeepLink(projectId, item.sessionId);
      if (href) seen.add(href);
      if (seen.size >= PREFETCH_LIMIT) break;
    }
    return [...seen];
  }, [items, projectId]);
  const warmKey = warmHrefs.join('|');
  useEffect(() => {
    for (const href of warmKey ? warmKey.split('|') : []) router.prefetch(href);
  }, [warmKey, router]);

  const refreshInbox = () => invalidateReviewInbox(qc, projectId);
  // Hover or focus on a row: the pane's change, diff and merge check load before the click.
  const prefetchChange = usePrefetchChangeRequest();

  function recoverChange(
    item: Extract<(typeof items)[number], { kind: 'change' }>,
    conflicts: string[],
  ) {
    const detail = item.detail;
    if (!detail.crId || detail.number == null) return;
    void startRecovery(
      {
        crId: detail.crId,
        number: detail.number,
        title: item.title,
        headRef: detail.advanced.headRef,
        baseRef: detail.advanced.baseRef,
        // The change's own session fixes it when it still runs; else a new one does.
        ...(item.sessionId ? { originSessionId: item.sessionId } : {}),
      },
      {
        kind: 'merge_conflict',
        conflicts,
      },
      closeCustomize,
      // The Review page stays put: the prompt goes to the session, a toast links to it.
      true,
    );
  }

  // Each branch resolves when the server accepted the verdict and rejects when
  // it refused, so the inbox can roll its optimistic status back. A branch
  // that shows its own success toast resolves `REVIEW_VERDICT_ANNOUNCED`.
  function handleAct(
    id: string,
    verdict: ReviewVerdict,
    feedback?: string,
    reviewed?: ReviewedAccept,
  ): Promise<unknown> {
    return new Promise<unknown>((settle, refuse) => {
      actOnItem(id, verdict, feedback, () => settle(REVIEW_VERDICT_ANNOUNCED), () => settle(undefined), refuse, reviewed);
    });
  }

  /**
   * Dismiss closes the change request, with the reason when the person gave
   * one. The work is kept, so Undo reopens it. Resolves with the server's
   * answer.
   */
  async function closeWithUndo(crId: string, entity: { label: string } | undefined, input?: ChangeRequestDismissInput) {
    try {
      const result = await closeChangeRequest(projectId, crId, input);
      invalidateAfterChangeRequestWrite(qc, projectId);
      undoToast(tI18nComplete.raw('text5280b011dd29'), {
        undoLabel: tI18nComplete.raw('texta8283ade3185'),
        onUndo: () => {
          reopen.mutateAsync(crId).then(
            () => {
              infoToast(tI18nComplete.raw('text5d561a1e3f17'));
              refreshInbox();
            },
            () => errorToast(tChange('reopenFailed'), { entity }),
          );
        },
      });
      refreshInbox();
      return result;
    } catch (e) {
      errorToast(tChange('closeFailed'), { entity });
      throw e;
    }
  }

  function entityOf(id: string) {
    const item = items.find((candidate) => candidate.id === id);
    const number = item?.kind === 'change' ? item.detail.number : undefined;
    return item ? { label: number != null ? `#${number} ${item.title}` : item.title } : undefined;
  }

  /** Every open item, read through every page: Merge all and Dismiss old reach past the loaded ones. */
  async function listAllItems(): Promise<AllReviewItems> {
    const all: AllReviewItems = { items: [], complete: false };
    let cursor: string | undefined;
    for (let page = 0; page < READ_ALL_MAX_PAGES; page += 1) {
      const res = await listReviewItems(projectId, { segment: 'needs_you', limit: 200, cursor });
      for (const row of res.review_items) all.items.push(mapApiReviewItem(row, projectName, sessionLabels));
      if (!res.next_cursor) return { ...all, complete: true };
      cursor = res.next_cursor;
    }
    return all;
  }

  /** Whether the change is already where the action would put it: somebody else, or a lost answer. */
  async function alreadyIs(crId: string, status: 'merged' | 'closed'): Promise<boolean> {
    try {
      return (await fetchChangeRequest(projectId, crId)).change_request.status === status;
    } catch {
      return false;
    }
  }

  function actOnItem(
    id: string,
    verdict: ReviewVerdict,
    feedback: string | undefined,
    announced: () => void,
    accepted: () => void,
    refused: (error: unknown) => void,
    reviewed?: ReviewedAccept,
  ) {
    // Each call awaits its own promise: per-call `mutate` callbacks fire only
    // for an observer's latest call, so two verdicts flushed together (the
    // swipe deck's Undo windows) would drop the first one's result.
    // The shared parameter-review component calls this for one exact action.
    const executionId = connectorCallId(id);
    if (executionId) {
      resolve
        .mutateAsync({ executionId, decision: verdict === 'approve' ? 'approve' : 'deny', note: feedback })
        .then(
          () => {
            if (verdict === 'approve') successToast(tI18nComplete.raw('text2b2b0a697042'));
            else infoToast(tI18nComplete.raw('textda404deb110f'));
            announced();
          },
          (e: Error) => {
            refused(e);
            if (!isApprovalExpiredError(e)) return errorToast(e.message);
            errorToast(tHardcodedUi('approvalPage.expiredHint'));
            refreshInbox();
          },
        );
      return;
    }
    // Change Requests ship/close through their own flow — the review `/act`
    // endpoint 409s on `cr:` ids ("act on this item from its source view").
    const crId = crChangeRequestId(id);
    if (crId) {
      // A failure toast names its change: the pane has already moved on to the
      // next item when the server answers.
      const item = items.find((candidate) => candidate.id === id);
      const number = item?.kind === 'change' ? item.detail.number : undefined;
      const entity = item
        ? { label: number != null ? `#${number} ${item.title}` : item.title }
        : undefined;
      if (verdict === 'approve') {
        const target = { crId, number, title: item?.title };
        // The swipe deck names the revision it captured at the swipe; every
        // other control merges at the revision of the diff on screen.
        merge.mutateAsync(reviewed ? { crId, expectedRevision: reviewed.expectedRevision } : crId).then(
          () => {
            successToast(
              number != null
                ? tChange('mergedToast', { number })
                : tUndo('mergedToastUnnumbered'),
              { entity, actions: [undo.undoAction(target)] },
            );
            refreshInbox();
            announced();
          },
          (e: unknown) => {
            // Not the suggestion the person reviewed: nothing merged. The merge hook reads it
            // and its diff again; the item is back in the list to review again.
            if (isSuggestionReviewStale(e)) {
              refused(e);
              refreshInbox();
              errorToast(tChange('suggestionChanged'), { entity });
              return;
            }
            // The list may be stale (already merged, a new push): read it again.
            refreshInbox();
            const conflicts = readMergeError(e).data.conflicts;
            const { failure, settled } = mergeFeedback.report(e, {
              target,
              onSettled: refreshInbox,
              handlers: {
                solve_with_agent:
                  item?.kind === 'change'
                    ? () => recoverChange(item, Array.isArray(conflicts) ? (conflicts as string[]) : [])
                    : undefined,
                try_again: () => actOnItem(id, 'approve', undefined, noop, noop, noop),
                dismiss: () => actOnItem(id, 'dismiss', undefined, noop, noop, noop),
              },
            });
            // A merge that already landed is a success. One that ran out of
            // time keeps its row "Merging" until the change settles.
            if (failure.kind === 'landed') announced();
            else if (settled) void settled.then((done) => (done ? announced() : refused(e)));
            else refused(e);
          },
        );
      } else if (verdict === 'reject' || verdict === 'dismiss') {
        // Dismiss closes the change request. The work is kept, so Undo reopens it.
        closeWithUndo(crId, entity).then(announced, refused);
      } else {
        // "Request changes" → persist the note on the change AND deliver it to the
        // agent that opened it (backend boots the sandbox + sends the prompt). No
        // navigation; the item moves to Waiting once the note lands.
        const note = (feedback ?? '').trim();
        if (!note) {
          infoToast(tI18nComplete.raw('text8918eace1b87'));
          refused(new Error('A change request needs a note.'));
          return;
        }
        requestChanges.mutateAsync({ crId, feedback: note }).then(
          (res) => {
            successToast(
              res.delivering
                ? tI18nComplete.raw('text99764404a562')
                : tI18nComplete.raw('text871f77182091'),
            );
            refreshInbox();
            announced();
          },
          (e: Error) => {
            refused(e);
            errorToast(e.message);
          },
        );
      }
      return;
    }
    act.mutateAsync({ id, verdict, feedback }).then(accepted, (e: Error) => {
      refused(e);
      errorToast(e.message);
    });
  }

  // Bulk verdicts send every id the inbox chose: native, and `call:` for
  // Approve and Deny. The server decides each one and answers one result per
  // id, which the inbox reads for its optimistic update and its toast.
  async function handleBulkAct(ids: string[], verdict: ReviewVerdict) {
    const res = await bulk.mutateAsync({ ids, verdict });
    return res.results;
  }

  function openSession(sessionId: string) {
    // "See progress" only VIEWS the session — feedback delivery goes through
    // the backend now. Clear any stale queued prompt so navigating can't
    // auto-send a leftover message (e.g. from an earlier client-side attempt).
    const href = itemDeepLink(projectId, sessionId);
    if (!href) return;
    clearStartStash(sessionId);
    closeCustomize();
    // nav-contract: prefetch-only — the shared inbox hands back only a
    // sessionId through `onOpenSession`, so the control is a button there.
    // The effect above has already warmed this href.
    router.push(href);
  }

  // The one count every surface shows, and whether a store behind it did not answer.
  const needs = useReviewNeeds(projectId);
  const { segmentTotals } = useReviewSessionSummary(projectId, { enabled: !!projectId });
  return (
    <>
    {undo.confirm}
    <ReviewCenter
      sessionAsks={openAsks}
      accessRequests={accessRequests}
      renderAccessRequest={(id) => (
        <div className="space-y-6">
          <GrantRequestsSection
            workspaceId={projectId}
            sessionlessOnly
            highlightId={id?.startsWith(ACCESS_REQUEST_PREFIX) ? id.slice(ACCESS_REQUEST_PREFIX.length) : null}
          />
          <JoinRequestsSection
            workspaceId={projectId}
            highlightId={id?.startsWith(JOIN_REQUEST_PREFIX) ? id.slice(JOIN_REQUEST_PREFIX.length) : null}
          />
        </div>
      )}
      needsYouDeck={
        projectId && askUsed
          ? ({ paused, keysOff, visibleAskIds, selectedAskId, onClearSelection, onOpenSession }) => (
              // `empty={null}`: in the 5 s Undo window after the last card the
              // deck draws nothing; the page shows its own empty state.
              <Suspense fallback={null}>
                <AskDeck
                  projectId={projectId}
                  onOpenSession={onOpenSession}
                  empty={null}
                  paused={paused}
                  keysOff={keysOff}
                  visibleAskIds={visibleAskIds}
                  onHiddenAskIdsChange={setHiddenAskIds}
                  selectedAskId={selectedAskId}
                  onClearSelection={onClearSelection}
                />
              </Suspense>
            )
          : undefined
      }
      autoDismiss={(days) => <AutoDismissRow projectId={projectId} days={days} />}
      initialItems={items}
      // Behind `review_swipe`: Needs you opens on the swipe deck.
      deckEnabled={deckEnabled}
      defaultView={deckEnabled ? 'cards' : 'list'}
      segment={segment}
      onSegmentChange={setSegment}
      loadMore={
        hasNextPage
          ? {
              pages: data?.pages.length,
              onLoadMore: () => void fetchNextPage({ cancelRefetch: false }),
              isLoading: isFetchingNextPage,
              isError: isFetchNextPageError,
            }
          : undefined
      }
      isLoading={isLoading}
      isFetching={isFetching}
      // A linked item outside the pages holds the skeleton until its own read settles.
      // The Cards flag settles first too: Cards opens on the deck, not on the first item.
      // A linked access request waits for the requests, loaded or failed.
      isFetched={isFetched && !deckFlag.isLoading && (!linkedMissing || linked.isFetched) && (!requestLinked || (requests.isFetched && feed.isFetched))}
      isError={isError}
      incomplete={needs.incomplete || asks.isError || requests.isError || feed.isError}
      sessionLabels={sessionLabels}
      onAct={handleAct}
      onBulkAct={handleBulkAct}
      // One merge per change, low risk only.
      // The server rates each one again on the commits it lands.
      onMergeLowRisk={!changeRequestControlsFrom(cans).canMerge ? undefined : async (id) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        try {
          await performMerge(projectId, crId, undefined, { max_risk: 'low' });
        } catch (e) {
          // Already in the workspace: merged. Out of time: the merge may still
          // land, so read the change until it settles.
          if (readMergeError(e).code === 'CR_NOTHING_TO_MERGE') return;
          if (
            isStillMerging(e)
              ? await waitForChangeRequest(
                  () => fetchChangeRequest(projectId, crId),
                  (cr) => cr.status === 'merged',
                )
              : await alreadyIs(crId, 'merged')
          ) {
            return;
          }
          throw e;
        }
      }}
      // One change of a bulk dismiss: no toast of its own, the run says how it ended.
      onCloseChange={!changeRequestControlsFrom(cans).canClose ? undefined : async (id) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        try {
          await closeChangeRequest(projectId, crId);
        } catch (e) {
          if (!(await alreadyIs(crId, 'closed'))) throw e;
        }
      }}
      onBulkChangesDone={() => {
        invalidateAfterChangeRequestWrite(qc, projectId);
        refreshInbox();
      }}
      // Work decisions need the displayed revision. Neither a swipe nor a bulk action carries it.
      verdictAllowed={(item, verdict) => !(item.kind === 'output' && item.detail.work) && reviewVerdictAllowed(item, verdict, cans)}
      onRefresh={() => {
        void refetch();
        refreshInbox();
        void requests.refetch();
        void feed.refetch();
      }}
      recoveringCrId={startingCrId}
      onRecoverChange={recoverChange}
      onOpenSession={openSession}
      lowRiskReadyTotal={lowRiskReadyTotal}
      needsYouTotal={needs.total}
      segmentTotals={segmentTotals}
      listAllItems={listAllItems}
      onPrefetch={(item) => {
        const crId = crChangeRequestId(item.id);
        if (crId) {
          prefetchChange(crId, {
            mergePreview: item.status === 'needs_you',
            headRef: item.kind === 'change' ? item.detail.advanced.headRef : undefined,
          });
        }
      }}
      onReply={async (id, input) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        const result = await replyToChangeRequest(projectId, crId, input);
        refreshInbox();
        return result;
      }}
      onSetRisk={async (id, level) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        await setChangeRequestRisk(projectId, crId, { level });
        invalidateAfterChangeRequestWrite(qc, projectId);
        refreshInbox();
      }}
      onDismissChange={async (id, input) => {
        const crId = crChangeRequestId(id);
        if (!crId) throw new Error('Not a change request');
        await closeWithUndo(crId, entityOf(id), input);
      }}
    />
    </>
  );
}
