/**
 * The Approvals screen: the Review Center (approvals, outputs, decisions, and
 * change requests that wait on a person).
 *
 * This file is the data half. Reads are `@kortix/sdk/react` hooks; every
 * verdict is one `kortix().project(id)` call, routed the way the web routes it
 * (`review-center-connected.tsx` `handleAct`):
 *
 * - `call:<id>` connector approval -> `approvals.resolve` (approve or deny).
 * - `cr:<id>` change request -> `changeRequests.merge` (approve),
 *   `.close` (reject), `.requestChanges` (changes). The review `/act` route
 *   answers 409 for an adapted id by design. An opened change request reads
 *   its diff with the revision paired to it (`diffWithRevision`: the record
 *   before the diff); the detail shows that diff's files, and approve names
 *   that revision. A git change request has none: its merge body stays `{}`.
 * - any other id -> `review.act` with the verdict and the text as `feedback`.
 *
 * It renders `<ApprovalsView/>`, which knows nothing about the SDK. No flag
 * gates the Review Center.
 */

import { isSuggestionReviewStale, mapApiReviewItem, reviewItemTarget } from '@kortix/sdk';
import type {
  ApiReviewItem,
  ChangeRequestDiffWithRevision,
  ReviewItem,
  ReviewSegment,
} from '@kortix/sdk';
import { qk, reviewItemsOf, useReviewItemPages, useReviewSummary } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { kortix } from '../../kortix.ts';
import { openUrl } from '../../lib/open-url.ts';
import { theme } from '../../theme.ts';
import type { ScreenProps } from '../../screens.tsx';
import { useScreenAction } from '../../ui/index.ts';
import {
  VERB_LABEL,
  type Verb,
  groupRows,
  toApprovalRow,
  webReviewUrl,
} from './approvals-model.ts';
import { type ApprovalDetail, ApprovalsView } from './approvals-view.tsx';

export type ApprovalsScreenProps = Pick<
  ScreenProps,
  'projectId' | 'focused' | 'width' | 'height' | 'webBaseUrl' | 'onBack' | 'onOpenSession' | 'onToast'
>;

/** The web polls the open list every 8 s. */
const LIST_POLL_MS = 8_000;
/** How often the age column is recomputed. */
const CLOCK_TICK_MS = 30_000;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Unknown error';
}

/**
 * The one line a refused approve of a suggestion shows: 409
 * `suggestion_changed` (it changed after it was opened) or 400
 * `expected_revision_required` (its files were not read).
 */
export function staleApproveText(error: unknown): string {
  return (error as { code?: unknown }).code === 'suggestion_changed'
    ? 'This suggestion changed since you opened it. Nothing was merged. Open it again, then approve.'
    : 'Nothing was merged: this suggestion was not read yet. Open it again, then approve.';
}

/**
 * The change item with the files and line counts of `read`: the diff its
 * approve is paired with. The inbox row carries none.
 */
export function withReadDiff(item: ReviewItem, read: ChangeRequestDiffWithRevision): ReviewItem {
  if (item.kind !== 'change') return item;
  const { diff } = read;
  return {
    ...item,
    detail: {
      ...item.detail,
      advanced: {
        ...item.detail.advanced,
        additions: diff.additions,
        deletions: diff.deletions,
        files: diff.files.map((file) => ({
          path: file.path,
          status: file.status === 'added' || file.status === 'deleted' ? file.status : 'modified',
          additions: file.additions,
          deletions: file.deletions,
        })),
      },
    },
  };
}

/** The toast after a verdict, past tense. */
export function doneText(verb: Verb, id: string): string {
  const target = reviewItemTarget(id);
  const merges = target.type === 'change_request';
  switch (verb) {
    case 'approve':
      return merges ? 'Change merged.' : 'Approved.';
    case 'reject':
      return merges ? 'Change closed.' : target.type === 'connector_call' ? 'Denied.' : 'Rejected.';
    case 'changes':
      return 'Changes requested.';
    case 'dismiss':
      return 'Dismissed.';
    case 'answer':
      return 'Answer sent.';
  }
}

export function ApprovalsScreen({
  projectId,
  focused,
  width,
  height,
  webBaseUrl,
  onBack,
  onOpenSession,
  onToast,
}: ApprovalsScreenProps) {
  const client = useQueryClient();
  const [segment, setSegment] = useState<ReviewSegment>('needs_you');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { busy, run, refresh } = useScreenAction(onToast);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const pid = projectId ?? '';
  // Each segment is its own paged server read (KRTX-2316).
  const pages = useReviewItemPages(pid, { segment }, { refetchInterval: LIST_POLL_MS });
  const summary = useReviewSummary(pid);
  const apiRows = useMemo<ApiReviewItem[]>(() => reviewItemsOf(pages.data), [pages.data]);
  const items = useMemo<ReviewItem[]>(() => apiRows.map((row) => mapApiReviewItem(row)), [apiRows]);
  const rows = useMemo(() => groupRows(items.map(toApprovalRow)), [items]);

  // An opened connector call is read by id once: that read loads its content
  // (the draft, the pull request). An item past the loaded pages, or one a
  // verdict just moved to another list, is read by id too.
  const listed = items.find((item) => item.id === detailId) ?? null;
  const isCall = detailId !== null && reviewItemTarget(detailId).type === 'connector_call';
  const byId = useQuery({
    queryKey: [...qk.project.reviewItemsScope(pid), 'item', detailId ?? ''],
    queryFn: async () =>
      (
        await kortix()
          .project(pid)
          .review.get(detailId as string)
      ).review_item,
    enabled: Boolean(pid) && detailId !== null && (isCall || listed === null),
    staleTime: 5_000,
    retry: false,
  });
  // An opened change request: its diff and the revision an approve names,
  // read as one pair (the record first). Under the inbox scope, so the
  // re-read after a verdict reads it again.
  const changeId = detailId === null ? null : reviewItemTarget(detailId);
  const crId = changeId?.type === 'change_request' ? changeId.changeRequestId : null;
  const headRef = listed?.kind === 'change' ? listed.detail.advanced.headRef : undefined;
  const pair = useQuery({
    queryKey: [...qk.project.reviewItemsScope(pid), 'change-diff', crId ?? ''],
    queryFn: () =>
      kortix()
        .project(pid)
        .changeRequests.diffWithRevision(crId as string, headRef ? { head_ref: headRef } : undefined),
    enabled: Boolean(pid) && crId !== null && (listed !== null || byId.data !== undefined),
    staleTime: 5_000,
    retry: false,
  });
  const detail = useMemo<ApprovalDetail | null>(() => {
    if (detailId === null) return null;
    const fresh = byId.data ? mapApiReviewItem(byId.data) : null;
    const read = (item: ReviewItem) => (pair.data ? withReadDiff(item, pair.data) : item);
    // The revision read with the files shown: one value of one read.
    const revision = pair.data?.revision;
    if (listed) {
      // Only the detail comes from the by-id read; the status stays the list's.
      const item = fresh && isCall ? ({ ...listed, detail: fresh.detail } as ReviewItem) : listed;
      return {
        item: read(item),
        loading: (isCall && byId.isLoading) || (crId !== null && pair.isLoading),
        revision,
      };
    }
    return fresh ? { item: read(fresh), loading: crId !== null && pair.isLoading, revision } : null;
  }, [detailId, listed, byId.data, byId.isLoading, isCall, crId, pair.data, pair.isLoading]);

  const refreshInbox = useCallback(async () => {
    if (!pid) return;
    await Promise.all([
      client.invalidateQueries({ queryKey: qk.project.reviewItemsScope(pid) }),
      client.invalidateQueries({ queryKey: qk.project.reviewSummary(pid) }),
      client.invalidateQueries({ queryKey: qk.project.needsInput(pid) }),
    ]);
  }, [client, pid]);

  const act = useCallback(
    (id: string, verb: Verb, text: string, revision?: number) => {
      if (!projectId) return;
      const project = kortix().project(projectId);
      const target = reviewItemTarget(id);
      const note = text.trim();
      // The revision paired with the files the detail showed when `a` was
      // pressed (the view captured it). Never the cache now: a read inside
      // the confirm may have moved it.
      const expected = target.type === 'change_request' ? revision : undefined;
      run(`${VERB_LABEL[verb].toLowerCase()}…`, async () => {
        try {
          if (target.type === 'connector_call') {
            await project.approvals.resolve(
              target.executionId,
              verb === 'approve' ? 'approve' : 'deny',
              note ? { note } : {},
            );
          } else if (target.type === 'change_request') {
            if (verb === 'approve') {
              await project.changeRequests.merge(
                target.changeRequestId,
                expected === undefined ? undefined : { expected_revision: expected },
              );
            }
            else if (verb === 'reject') await project.changeRequests.close(target.changeRequestId);
            else await project.changeRequests.requestChanges(target.changeRequestId, note);
          } else {
            await project.review.act(id, { verdict: verb, ...(note ? { feedback: note } : {}) });
          }
          await refreshInbox();
          return doneText(verb, id);
        } catch (error) {
          void refreshInbox();
          const code = (error as { code?: string }).code;
          // Not the suggestion the person read: nothing merged; the re-read
          // above reads it again when it is opened.
          if (isSuggestionReviewStale(error)) throw new Error(staleApproveText(error));
          // The server runs a merge of it on: it can still land.
          if (verb === 'approve' && code === 'CR_HELD_MERGE_BUSY') return 'This change is still merging. Refresh to see when it lands.';
          throw new Error(
            code === 'MERGE_CONFLICT'
              ? 'Merge conflict. Resolve it in Review or the web app.'
              : errorText(error),
          );
        }
      });
    },
    [projectId, refreshInbox, run],
  );

  const openWeb = useCallback(
    (id: string) => {
      if (!projectId) return;
      void openUrl(webReviewUrl(webBaseUrl, projectId, id))
        .then(() => onToast('Opened in the browser.'))
        .catch((error: unknown) => onToast(errorText(error), 'error'));
    },
    [projectId, webBaseUrl, onToast],
  );

  const refreshList = useCallback(() => {
    refresh('refreshing…', () => Promise.all([pages.refetch(), summary.refetch()]));
  }, [refresh, pages.refetch, summary.refetch]);

  const loadMore = useCallback(() => {
    if (pages.hasNextPage && !pages.isFetchingNextPage) void pages.fetchNextPage();
  }, [pages.hasNextPage, pages.isFetchingNextPage, pages.fetchNextPage]);

  if (!projectId) {
    return (
      <box flexDirection="column" width={width}>
        <text fg={theme.faint}>No workspace open. Type /workspaces to pick one.</text>
      </box>
    );
  }

  return (
    <ApprovalsView
      rows={rows}
      segment={segment}
      needsYouCount={summary.data?.needs_you_total ?? null}
      focused={focused}
      width={width}
      height={height}
      now={now}
      loading={pages.isLoading}
      errorMessage={pages.isError ? errorText(pages.error) : null}
      busyMessage={busy}
      hasMore={Boolean(pages.hasNextPage)}
      detail={detail}
      onSegmentChange={setSegment}
      onOpenDetails={setDetailId}
      onAct={act}
      onOpenSession={onOpenSession}
      onOpenWeb={openWeb}
      onLoadMore={loadMore}
      onRefresh={refreshList}
      onBack={onBack}
    />
  );
}
