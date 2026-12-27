'use client';

import { getProject, type ApiReviewItem, REVIEW_CONTROL_ACTIONS, reviewVerdictAllowed } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { ArrowDownIcon, ArrowSquareOutIcon, ArrowUpIcon, DotsThreeIcon, FastForwardIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useMemo, useRef, useState, type ReactNode } from 'react';

import { ProjectFilesProvider } from '../../files/project/context';
import { useMediaQuery } from '../../hooks/use-media-query';
import { useTranslations } from '../../i18n';
import { useProjectCans } from '../../internal/lib/use-project-can';
import { reviewItemLink, uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import { Hint } from '../../primitives/hint';
import { Modal, ModalContent, modalDismissesOnOutsideInteraction, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, infoToast, successToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';
import { ApprovalDecisionPane, reviewApprovalAsker, reviewApprovalDetails } from './approval-modal';
import { invalidateReviewInbox, useActReviewItem, useResolveReviewApproval, useReviewItemById } from '../../files/project/hooks/use-review-items';
import { mapApiReviewItem, statusToVerdict } from './map';
import { connectorCallId, isApprovalExpiredError } from './review-actions';
import type { ReviewActions } from './review-detail';
import type { ReviewItem } from './types';
import { afterAnswer, useAutoAdvance, useReviewQueue } from './review-queue';
import { ReviewCard, ReviewNote } from './review-card';
import { reviewStatusLabel } from './review-meta';
import { CloseAction } from '../../session/agents/subagent-dialog-content';
import { ReviewChat } from './review-chat';
import { ActivitySide, ReviewSideButtons, type ReviewSide } from './review-side';
import { SnoozeMenu, useSnoozeLabel } from './snooze-menu';
import { WorkCard } from './work-card';

const ReviewDetail = lazy(() => import('./review-detail').then((m) => ({ default: m.ReviewDetail })));
/** Room for the work and its conversation side by side; below it an output is a card. */
const SIDE_BY_SIDE = '(min-width: 1024px)';

const CHAT_COLUMN = 'w-[26rem] shrink-0 border-s xl:w-[29rem]';

const KindBody = lazy(() => import('./review-detail').then((m) => ({ default: m.KindBody })));

/**
 * One review item over the page on screen: an output an agent submitted, a
 * connector approval, a decision. It is read, answered and closed here, and the
 * page under it stays where it was. `itemId` null: closed. A change request has
 * its own dialog (`ChangeRequestOverPage`).
 */
export function ReviewItemOverPage({
  projectId,
  itemId,
  onChange,
}: {
  projectId: string;
  /** The id Review uses: `<uuid>` or `call:<execution id>`. */
  itemId: string | null;
  onChange: (itemId: string | null) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tChange = useTranslations('sessionUi.changeRequest');
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  const { data: row, isError, refetch } = useReviewItemById(projectId, itemId, !!itemId);
  const [shownId, setShownId] = useState(itemId);
  // The closing dialog keeps its item while it fades.
  if (itemId && itemId !== shownId) setShownId(itemId);
  const reviewPath = uiRoutes().review?.(projectId);
  const close = () => onChange(null);
  const content = useRef<HTMLDivElement>(null);
  const router = useUiRouter();
  const { queue, besideChat } = useReviewQueue(projectId, itemId, row?.agent ?? null);
  const place = itemId ? queue.indexOf(itemId) : -1;
  const [autoAdvance, setAutoAdvance] = useAutoAdvance();
  /** Answered: the next one that waits, or back to the page. */
  const answered = () => onChange(autoAdvance && itemId ? afterAnswer(queue, itemId) : null);
  const step = (by: number) => {
    const to = queue[place + by];
    if (to && !noteTyped()) onChange(to);
  };
  const snoozeLabel = useSnoozeLabel();
  const heading = (item: ApiReviewItem) => {
    if (item.snooze) return snoozeLabel(item.snooze.until);
    return item.status === 'needs_you' ? t('needsYou') : t('title');
  };
  // An output with a conversation behind it: the work, and the chat it came from beside it.
  const roomy = useMediaQuery(SIDE_BY_SIDE);
  const chatId = roomy && row?.kind === 'output' && !connectorCallId(row.review_item_id) ? row.origin_session_id : null;
  const [side, setSide] = useState<ReviewSide | null>('session');
  const [activity, setActivity] = useState<HTMLElement | null>(null);
  // The window opens at its final size: it never grows once the item has loaded.
  const wide = row ? !!chatId : roomy && besideChat && !isError;
  const ownBar = !!row && !chatId && drawsOwnBar(row);
  /** A note or a reply is typed and not sent: Escape and a click outside must not discard it. */
  const noteTyped = () =>
    [...(content.current?.querySelectorAll('textarea') ?? [])].some((field) => !field.readOnly && field.value.trim() !== '') ||
    [...(content.current?.querySelectorAll('[contenteditable="true"]') ?? [])].some((field) => field.textContent?.trim());
  const menu =
    shownId && reviewPath ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={t('more')} className="text-muted-foreground hover:text-foreground">
            <DotsThreeIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() => {
              close();
              router.push(reviewItemLink(reviewPath, shownId));
            }}
          >
            <ArrowSquareOutIcon />
            {tChange('openInReview')}
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem reverse indicator="check" onSelect={(event) => event.preventDefault()} checked={autoAdvance} onCheckedChange={setAutoAdvance}>
            <FastForwardIcon />
            {t('autoAdvance')}
          </DropdownMenuCheckboxItem>
        </DropdownMenuContent>
      </DropdownMenu>
    ) : null;
  return (
    <ProjectFilesProvider value={{ projectId, ref: project.data?.default_branch ?? 'main', defaultBranch: project.data?.default_branch }}>
      <Modal open={!!itemId} onOpenChange={(open) => !open && close()}>
        <ModalContent
          ref={content}
          variant="base"
          onEscapeKeyDown={(event) => {
            if (hasOpenFloatingLayer()) return event.preventDefault();
            // The first Escape leaves the field; the next one closes.
            if (noteTyped() && document.activeElement?.matches('textarea, input, [contenteditable="true"]') && content.current?.contains(document.activeElement)) {
              event.preventDefault();
              content.current.focus();
            }
          }}
          onInteractOutside={(event) => {
            if (noteTyped() || !modalDismissesOnOutsideInteraction(event.detail.originalEvent.target, true)) event.preventDefault();
          }}
          aria-describedby={undefined}
          data-testid="review-item-over-page"
          overlayClassName="bg-black/40 backdrop-blur-none" /* audit:allow the dimmer is black in both themes, as in ModalOverlay */
          onOpenAutoFocus={(event) => {
            // The title, not the first button: a long card is read from the top.
            event.preventDefault();
            (content.current?.querySelector<HTMLElement>('[data-autofocus]') ?? content.current)?.focus();
          }}
          className={cn(
            'flex max-h-[90dvh] min-h-0 w-full flex-col gap-0 space-y-0 overflow-hidden p-0 outline-none',
            wide
              ? // Nearly the whole screen: a smaller zoom, or its edges travel too far.
                'h-[92dvh] max-h-[92dvh] lg:h-[92dvh] lg:max-w-[min(96vw,100rem)] lg:data-[state=closed]:zoom-out-[0.98] lg:data-[state=open]:zoom-in-[0.98]'
              : ownBar ? 'lg:max-w-3xl' : 'lg:max-w-xl',
          )}
          showCloseButton={!chatId}
          closeButtonChildren={chatId ? null : menu}
        >
          {row && chatId ? (
            <>
              <ModalTitle className="sr-only">{row.title}</ModalTitle>
              <ReviewBesideChat
                key={row.review_item_id}
                projectId={projectId}
                projectName={project.data?.name ?? ''}
                row={row}
                chat={<ReviewChat key={chatId} projectId={projectId} sessionId={chatId} item={toItem(row, project.data?.name ?? '')} onClose={close} onLeave={close} />}
                side={side}
                activityTarget={side === 'activity' ? activity : null}
                activity={<ActivitySide target={setActivity} end={<CloseAction onClose={close} />} />}
                position={place >= 0 ? `${place + 1}/${queue.length}` : undefined}
                onPrev={place > 0 ? () => step(-1) : undefined}
                onNext={place >= 0 && place < queue.length - 1 ? () => step(1) : undefined}
                onClose={close}
                // The work stays on screen after an answer, so its next version is seen here.
                onAnswered={() => {
                  const next = autoAdvance && itemId ? afterAnswer(queue, itemId) : null;
                  if (next) onChange(next);
                }}
                sideTools={
                  <>
                    {menu}
                    <ReviewSideButtons side={side} has={{ activity: !!row.metadata.work, session: true }} onSide={setSide} />
                    {side ? null : <CloseAction onClose={close} />}
                  </>
                }
              />
            </>
          ) : wide ? (
            <>
              <ModalTitle className="sr-only">{t('title')}</ModalTitle>
              <BesideChatSkeleton />
            </>
          ) : (
            <>
          {row && isCard(row) ? null : <ModalTitle className="sr-only">{row?.title ?? t('title')}</ModalTitle>}
          {ownBar ? null : (
            // The menu and the close button stand at the top right, on this row.
            <div className="flex h-8 shrink-0 items-center gap-1 ps-4 pe-24 mt-3 mb-2 text-sm">
              <span className="text-muted-foreground truncate">{row ? heading(row) : t('title')}</span>
              {place >= 0 ? <span className="text-muted-foreground ms-1 tabular-nums">{`${place + 1}/${queue.length}`}</span> : null}
              {place >= 0 && queue.length > 1 ? (
                <span className="ms-1 flex">
                  <Hint label={t('previous')} side="bottom">
                    <Button variant="ghost" size="icon-sm" aria-label={t('previous')} disabled={place === 0} onClick={() => step(-1)}>
                      <ArrowUpIcon />
                    </Button>
                  </Hint>
                  <Hint label={t('nextItem')} side="bottom">
                    <Button variant="ghost" size="icon-sm" aria-label={t('nextItem')} disabled={place === queue.length - 1} onClick={() => step(1)}>
                      <ArrowDownIcon />
                    </Button>
                  </Hint>
                </span>
              ) : null}
            </div>
          )}
          <div className={cn('flex min-h-0 flex-1 flex-col', row && isCard(row) ? 'overflow-hidden' : 'overflow-y-auto overscroll-contain')}>
            {row ? (
              <ReviewItemBody key={row.review_item_id} projectId={projectId} projectName={project.data?.name ?? ''} row={row} onClose={close} onAnswered={answered} />
            ) : isError ? (
              <ErrorState
                size="sm"
                className="my-auto"
                title={t('notFound')}
                action={
                  <Button variant="outline" onClick={() => void refetch()}>
                    {t('retry')}
                  </Button>
                }
              />
            ) : (
              <div aria-busy className="space-y-4 px-4 pt-1 pb-4">
                <Skeleton className="h-6 w-64" />
                <Skeleton className="aspect-video w-full rounded-lg" />
              </div>
            )}
          </div>
            </>
          )}
        </ModalContent>
      </Modal>
    </ProjectFilesProvider>
  );
}

/** An output shown beside its app or page needs the wide layout, which has a bar of its own. */
function drawsOwnBar(row: ApiReviewItem): boolean {
  return !row.metadata.work && !connectorCallId(row.review_item_id) && typeof row.detail.previewUrl === 'string';
}

/** An output or a decision: the card has its own title and keeps its controls in view. */
function isCard(row: ApiReviewItem): boolean {
  return !connectorCallId(row.review_item_id) && !drawsOwnBar(row);
}

const toItem = (row: ApiReviewItem, projectName: string): ReviewItem =>
  mapApiReviewItem(row, projectName, row.origin_session_id && row.origin_session_title ? { [row.origin_session_id]: row.origin_session_title } : {});

/** The window's own shape while the item loads. */
function BesideChatSkeleton() {
  return (
    <div aria-busy className="flex min-h-0 flex-1" data-testid="review-beside-chat-loading">
      <div className="min-w-0 flex-1">
        <div className="flex h-12 items-center border-b px-5">
          <Skeleton className="h-4 w-56" />
        </div>
        <div className="mx-auto max-w-5xl space-y-6 px-6 pt-6">
          <Skeleton className="h-4 w-64" />
          <Skeleton className="aspect-video w-full rounded-lg" />
        </div>
      </div>
      <div className={cn(CHAT_COLUMN, 'space-y-4')}>
        <div className="flex h-12 items-center border-b px-4">
          <Skeleton className="h-4 w-24" />
        </div>
        <div className="space-y-3 px-4">
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      </div>
    </div>
  );
}

/** The work with the Review page's own pane and bar, and `chat` beside it. */
function ReviewBesideChat({
  projectId,
  projectName,
  row,
  chat,
  side,
  activity,
  activityTarget,
  sideTools,
  position,
  onPrev,
  onNext,
  onClose,
  onAnswered,
}: {
  projectId: string;
  projectName: string;
  row: ApiReviewItem;
  chat: ReactNode;
  /** Hidden, the conversation keeps its place and a typed reply. */
  side: ReviewSide | null;
  activity: ReactNode;
  activityTarget: HTMLElement | null;
  sideTools: ReactNode;
  position?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onAnswered: () => void;
}) {
  const item = useMemo(() => toItem(row, projectName), [row, projectName]);
  const { actions } = useReviewItemActions(projectId, item, onClose, onAnswered);
  return (
    <div className="flex min-h-0 flex-1" data-testid="review-beside-chat">
      <BarAndBody>
        {(bar) => (
          <Suspense fallback={<Skeleton className="m-6 h-40" />}>
            <ReviewDetail
              item={item}
              barTarget={bar}
              actions={actions}
              onBack={onClose}
              onResolved={() => {}}
              onAnswered={onAnswered}
              onPrev={onPrev}
              onNext={onNext}
              // ← → stand in the bar with the verdicts.
              stepper={false}
              tools={position ? <span className="text-muted-foreground me-1 text-xs tabular-nums" data-testid="review-position">{position}</span> : null}
              sideTools={sideTools}
              activityTarget={activityTarget}
              closable={false}
              overPage
              inSidebar
            />
          </Suspense>
        )}
      </BarAndBody>
      <aside hidden={!side} className={cn(CHAT_COLUMN, 'duration-normal transition-opacity ease-out starting:opacity-0')}>
        <div hidden={side !== 'session'} className="h-full">{chat}</div>
        {side === 'activity' ? activity : null}
      </aside>
    </div>
  );
}

/** The title bar over the part that scrolls. Inside it, the bar would move with the bounce at either end. */
function BarAndBody({ children }: { children: (bar: HTMLElement) => ReactNode }) {
  const [bar, setBar] = useState<HTMLElement | null>(null);
  return (
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={setBar} className="shrink-0" data-testid="review-bar" />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none" tabIndex={-1} data-autofocus="" data-testid="review-body">
        {bar ? children(bar) : null}
      </div>
    </div>
  );
}

/** One item with the controls its kind takes. */
function ReviewItemBody({ projectId, projectName, row, onClose, onAnswered }: { projectId: string; projectName: string; row: ApiReviewItem; onClose: () => void; onAnswered: () => void }) {
  const item = useMemo(() => toItem(row, projectName), [row, projectName]);
  if (item.kind === 'output' && item.detail.work) {
    return <WorkCard projectId={projectId} item={item} work={item.detail.work} onAnswered={onAnswered} />;
  }
  return <PlainReviewItem projectId={projectId} item={item} plainWide={drawsOwnBar(row)} sessionTitle={row.origin_session_title ?? null} onClose={onClose} onAnswered={onAnswered} />;
}

/** What a person can do with an item over a page: the verdicts, and its session. */
function useReviewItemActions(projectId: string, item: ReviewItem, onClose: () => void, onAnswered: () => void) {
  const router = useUiRouter();
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const act = useActReviewItem();
  const openSession = (sessionId: string) => {
    onClose();
    router.push(uiRoutes().session(projectId, sessionId));
  };
  const actions: ReviewActions = {
    connected: true,
    allows: (candidate, verdict) => reviewVerdictAllowed(candidate, verdict, cans),
    pendingId: act.isPending ? item.id : null,
    decideAction: () => {},
    openSession,
    resolve: (id, status, _toast, feedback) => {
      const verdict = statusToVerdict(status);
      if (!verdict) return;
      act.mutate(
        { id, verdict, feedback },
        { onSuccess: onAnswered, onError: (error) => errorToast(error.message) },
      );
    },
  };
  return { actions, busy: act.isPending, cans, openSession };
}

/** An approval, a decision or an output without versions: answered once, then the dialog closes. */
function PlainReviewItem({ projectId, item, plainWide, sessionTitle, onClose, onAnswered }: { projectId: string; item: ReviewItem; plainWide: boolean; sessionTitle: string | null; onClose: () => void; onAnswered: () => void }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const qc = useQueryClient();
  const resolve = useResolveReviewApproval();
  const { actions, busy, cans, openSession } = useReviewItemActions(projectId, item, onClose, onAnswered);

  const approval = reviewApprovalDetails(item);
  const executionId = connectorCallId(item.id);
  if (approval && executionId) {
    const call = item.kind === 'approval' ? item.detail.actions?.[0] : undefined;
    return (
      <div className="flex flex-1 items-start justify-center px-4 pt-2 pb-8 sm:px-6">
        <ApprovalDecisionPane
          details={approval}
          previewAuthorized={call?.previewAuthorized !== false}
          resolvers={call?.resolvers}
          agentName={reviewApprovalAsker(item).agentName}
          sessionTitle={sessionTitle}
          busyDecision={resolve.isPending ? (resolve.variables?.decision ?? null) : null}
          onDecision={
            reviewVerdictAllowed(item, 'approve', cans)
              ? (decision, note) =>
                  resolve.mutate(
                    { executionId, decision, note },
                    {
                      onSuccess: () => {
                        if (decision === 'approve') successToast(tI18nComplete.raw('text2b2b0a697042'));
                        else infoToast(tI18nComplete.raw('textda404deb110f'));
                        onAnswered();
                      },
                      onError: (error) => {
                        errorToast(isApprovalExpiredError(error) ? tHardcodedUi('approvalPage.expiredHint') : error.message);
                        void invalidateReviewInbox(qc, projectId);
                      },
                    },
                  )
              : undefined
          }
          onOpenSession={item.sessionId ? () => openSession(item.sessionId!) : undefined}
        />
      </div>
    );
  }

  if (!plainWide && item.kind !== 'change') {
    return <PlainCard projectId={projectId} item={item} actions={actions} busy={busy} onAnswered={onAnswered} />;
  }
  return (
    <BarAndBody>
      {(bar) => (
        <Suspense fallback={<Skeleton className="m-6 h-40" />}>
          <ReviewDetail item={item} barTarget={bar} actions={actions} onBack={onClose} onResolved={() => {}} closable={false} stepper={false} overPage />
        </Suspense>
      )}
    </BarAndBody>
  );
}

/** An output without versions, or a decision: the same card, with the answers its kind takes. */
function PlainCard({ projectId, item, actions, busy, onAnswered }: { projectId: string; item: Exclude<ReviewItem, { kind: 'change' }>; actions: ReviewActions; busy: boolean; onAnswered: () => void }) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tStatus = useTranslations('hardcodedUi.i18nComplete');
  const [note, setNote] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const open = item.status === 'needs_you' || !!item.snooze;
  // Snoozed is still open: it can be answered without bringing it back first.
  const shown = open ? { ...item, status: 'needs_you' as const } : item;
  const canAct = open && actions.allows(item, 'approve');
  // A decision is answered by its options.
  const verdicts = canAct && item.kind !== 'decision';
  return (
    <ReviewCard
      item={item}
      busy={busy}
      footer={
        <>
          {verdicts ? <ReviewNote field={field} value={note} onChange={setNote} busy={busy} /> : null}
          {canAct ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="-ms-3 me-auto">
                <SnoozeMenu projectId={projectId} itemId={item.id} snooze={item.snooze} disabled={busy} onSnoozed={onAnswered} />
              </span>
              {verdicts ? (
                <>
                  <Button
                    variant="outline"
                    aria-label={t('mode.changes')}
                    disabled={busy}
                    onClick={() => (note.trim() ? actions.resolve(item.id, 'changes_requested', '', note.trim()) : field.current?.focus())}
                  >
                    {t('mode.changes')}
                  </Button>
                  <Button disabled={busy} onClick={() => actions.resolve(item.id, 'approved', '', note.trim() || undefined)}>
                    {t('approveWork')}
                  </Button>
                </>
              ) : null}
            </div>
          ) : !open ? (
            <p className="text-muted-foreground text-sm">{reviewStatusLabel(item.status, tStatus)}</p>
          ) : null}
        </>
      }
    >
      <Suspense fallback={<Skeleton className="h-40 w-full rounded-lg" />}>
        <KindBody compact item={shown} actions={actions} onClose={() => {}} />
      </Suspense>
    </ReviewCard>
  );
}
