'use client';

import {
  type ApiReviewAnchor,
  type ApiReviewWork,
  type ApiReviewWorkEvent,
  type ReviewWorkAction,
} from '@kortix/sdk';
import { agentDisplayName } from '@kortix/shared';
import { ArrowsOutSimpleIcon, ArrowCounterClockwiseIcon, CaretDownIcon, ChatCircleIcon, ChatTextIcon, CheckCircleIcon, CheckIcon, DotsThreeIcon, LinkSimpleIcon, ProhibitIcon, SlackLogoIcon } from '@phosphor-icons/react';
import { useCallback, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getFileCategory } from '../../files/viewer/preview-policy';
import { useLocale, useTranslations } from '../../i18n';
import { reviewItemLink } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { InlineMeta } from '../../primitives/inline-meta';
import { Input } from '../../primitives/input';
import { STATUS_TEXT } from '../../primitives/status';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { Textarea } from '../../primitives/textarea';
import { errorToast, successToast } from '../../primitives/toast';
import { useUiPathname } from '../../providers/ui-provider';
import { ChangeOutputPreview } from './change-output-preview';
import { useWorkVerdict } from '../../files/project/hooks/use-work-verdict';
import type { ReviewItem } from './types';
import { AgentMark } from '../../internal/components/agent-mark';
import { agentLooking, ReassignReview } from './reassign-review';
import { ReviewActionPill } from './review-action-pill';
import { timeAgo } from '../../internal/lib/relative-time';
import { SnoozeSubmenu, useSnooze, useSnoozeLabel } from './snooze-menu';
import { OpenSession } from './open-session';
import { ReviewFile } from './review-file';
import { WorkActivity } from './work-activity';
import { WorkPreview, WorkPreviewFullScreen } from './work-preview';

/** The events that answer a version. */
const VERDICTS: readonly string[] = ['approve', 'reject', 'changes'];

/** More outputs than this go in a menu: their tabs would not fit a row. */
const MAX_TABS = 5;

type Mode = 'ask' | 'changes' | 'comment' | 'reject';
type Output = Extract<ReviewItem, { kind: 'output' }>;
type Draft = {
  mode: Mode;
  revision: number;
  anchor: ApiReviewAnchor;
  feedback: string;
};
interface WorkReviewProps {
  projectId: string;
  item: Output;
  work: ApiReviewWork;
  onPrev?: () => void;
  onNext?: () => void;
  /** False where the bar above already says the title. */
  titled?: boolean;
  /** The session the work came from, by name. */
  sessionTitle?: string;
  onOpenSession?: () => void;
  /** Where the activity shows instead of under the work: a side panel, or `null` while that is closed. */
  activityTarget?: HTMLElement | null;
  /** This version was approved, sent back or rejected. */
  onAnswered?: () => void;
}

function timestamp(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

function describePlace(anchor: ApiReviewAnchor) {
  if (anchor.ms != null) return timestamp(anchor.ms);
  if (anchor.x != null && anchor.y != null)
    return Math.round(anchor.x * 100) + '%, ' + Math.round(anchor.y * 100) + '%';
  return anchor.location ?? '';
}

function FeedbackEditor({
  activeDraft,
  setDraft,
  saving,
  feedbackAllowed,
  onSend,
  onCancel,
}: {
  activeDraft: Draft;
  setDraft: (draft: Draft) => void;
  saving: boolean;
  feedbackAllowed: boolean;
  onSend: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const textId = useId();
  const locationId = useId();
  const kind = getFileCategory(activeDraft.anchor.path);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (feedbackAllowed && activeDraft.feedback.trim()) onSend();
      }}
    >
      <div className="space-y-1.5">
        <label htmlFor={textId} className="text-sm font-medium">
          {t(`mode.${activeDraft.mode}`)}
        </label>
        <Textarea
          id={textId}
          autoFocus
          required
          maxLength={2000}
          value={activeDraft.feedback}
          readOnly={!feedbackAllowed || saving}
          onChange={(e) => setDraft({ ...activeDraft, feedback: e.target.value })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-muted-foreground text-sm" htmlFor={locationId}>
          {t('location')}
        </label>
        <Input
          id={locationId}
          className="min-w-0 flex-1"
          maxLength={200}
          readOnly={!feedbackAllowed || saving}
          value={describePlace(activeDraft.anchor)}
          onChange={(e) =>
            setDraft({
              ...activeDraft,
              anchor: {
                path: activeDraft.anchor.path,
                location: e.target.value || undefined,
              },
            })
          }
        />
      </div>
      {kind === 'image' && <p className="text-muted-foreground text-sm">{t('pin')}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" type="button" disabled={saving} onClick={onCancel}>
          {t('cancel')}
        </Button>
        {feedbackAllowed && (
          <Button type="submit" disabled={saving || !activeDraft.feedback.trim()}>
            {t(`send.${activeDraft.mode}`)}
          </Button>
        )}
      </div>
    </form>
  );
}

function submittedAnchor(anchor: ApiReviewAnchor) {
  const location = anchor.location?.trim();
  const kind = getFileCategory(anchor.path);
  if (location && (kind === 'video' || kind === 'audio')) {
    const match = location.match(/^(\d{1,6}):([0-5]\d)$/);
    if (match) return { path: anchor.path, ms: (Number(match[1]) * 60 + Number(match[2])) * 1000 };
  }
  return { ...anchor, location: location || undefined };
}

/** Keep this version selected even if a new one arrives while the reviewer is typing. */
export function WorkReview({ projectId, item, work, onPrev, onNext, titled = true, sessionTitle, onOpenSession, activityTarget, onAnswered }: WorkReviewProps) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const locale = useLocale();
  const snoozeLabel = useSnoozeLabel();
  const snoozing = useSnooze(projectId, item.id);
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const pathname = useUiPathname();
  const [revision, setRevision] = useState(work.revision);
  const [path, setPath] = useState(work.files[0]?.path);
  const [compare, setCompare] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [mark, setMark] = useState<ApiReviewAnchor>();
  const [read, setRead] = useState<Set<string>>(new Set());
  const [receipt, setReceipt] = useState<ApiReviewWorkEvent>();
  const preview = useRef<HTMLDivElement>(null);
  const activePreview = useRef<HTMLDivElement>(null);
  const latest = revision === work.revision;
  const submissions = work.events.filter((event) => event.kind === 'submitted');
  const past = submissions.find((event) => event.revision === revision);
  const files = latest ? work.files : (past?.files ?? []);
  const file = files.find((candidate) => candidate.path === path) ?? files[0];
  const earlier = submissions.find((event) => event.revision === revision - 1);
  const requested = work.events.find((event) => event.kind === 'changes' && event.revision === revision - 1);
  const requestedPlace = requested?.anchor && describePlace(requested.anchor);
  const before = earlier?.files?.find((candidate) => candidate.path === file?.path);
  const next = latest ? work.next : past?.next;
  const fileKey = (name: string) => JSON.stringify([revision, name]);
  const currentKey = fileKey(file?.path ?? '');
  const inspected = files.every((candidate) => read.has(fileKey(candidate.path)));
  const onStatus = useCallback(
    (status: 'ready' | 'loading' | 'error') => {
      setRead((prev) => {
        if (prev.has(currentKey) === (status === 'ready')) return prev;
        const updated = new Set(prev);
        if (status === 'ready') updated.add(currentKey);
        else updated.delete(currentKey);
        return updated;
      });
    },
    [currentKey],
  );

  const act = useWorkVerdict(projectId, item.id, (row) => {
    setDraft(null);
    setMark(undefined);
    const event = row.metadata.work?.events.at(-1);
    setReceipt(event);
    if (event && VERDICTS.includes(event.kind)) onAnswered?.();
  });
  const again = useWorkVerdict(projectId, item.id);
  const submit = async (verdict: ReviewWorkAction['verdict']) => {
    if (!latest || (draft && draft.revision !== revision)) return;
    await act.send({
      revision,
      verdict,
      feedback: draft?.feedback.trim(),
      anchor: draft ? submittedAnchor(draft.anchor) : undefined,
    });
  };
  const start = (mode: Mode) => {
    const media = activePreview.current?.querySelector('audio,video') as HTMLMediaElement | null;
    media?.pause();
    const selection = window.getSelection();
    const quote =
      selection && activePreview.current?.contains(selection.anchorNode)
        ? selection.toString().trim().slice(0, 200)
        : '';
    const anchor: ApiReviewAnchor = { path: file.path };
    if (media) anchor.ms = Math.round(media.currentTime * 1000);
    if (quote) anchor.location = quote;
    setDraft({ mode, revision, anchor, feedback: '' });
    setMark(undefined);
    setReceipt(undefined);
    act.reset();
  };
  const show = (number: number, anchor?: ApiReviewAnchor) => {
    setRevision(number);
    setPath(anchor?.path ?? file?.path);
    setMark(anchor);
    setExpanded(false);
    setCompare(false);
    preview.current?.scrollIntoView?.({ block: 'nearest' });
    preview.current?.focus({ preventScroll: true });
  };
  const activeDraft =
    draft && draft.revision === revision && draft.anchor.path === file?.path ? draft : null;
  const kind = file && getFileCategory(file.path);
  const pending =
    (item.status === 'needs_you' || item.status === 'waiting') &&
    (receipt?.revision !== revision || !VERDICTS.includes(receipt.kind));
  const canAct = latest && pending && work.can_act;
  const feedbackAllowed = activeDraft && canAct;
  const canTakeOver = latest && pending && work.can_takeover && receipt?.kind !== 'takeover';
  const actionEvent = work.events.find((e) => e.id === receipt?.id) ?? receipt;
  // The answer this version has: the one just sent, else the last one stored.
  const answer =
    actionEvent && VERDICTS.includes(actionEvent.kind)
      ? actionEvent
      : work.events.findLast((e) => e.revision === revision && VERDICTS.includes(e.kind));
  const outcome = !draft && !canAct && !canTakeOver && answer?.revision === revision ? answer : undefined;
  const looking = agentLooking(work, item.status);
  // What the work waits for now, at the top of the activity.
  const now = item.snooze
    ? snoozeLabel(item.snooze.until)
    : item.status === 'needs_you'
      ? (looking ? t('agentLooking', { agent: looking.name }) : t('waitingForYou'))
      : item.status !== 'waiting'
      ? undefined
      : work.events.some((event) => event.revision === work.revision && event.kind === 'changes')
        ? t('waitingForChanges')
        : t('waitingForReviewer');
  if (!file) return <p role="alert">{t('unavailable')}</p>;
  const activity = <WorkActivity work={work} agent={item.agent} now={now} viewing={revision} titled={activityTarget === undefined} describe={describePlace} onOpen={(event) => show(event.revision, event.anchor)} onResend={again.isPending ? undefined : () => void again.send({ revision: work.revision, verdict: 'resend' })} />;
  return (
    <div className="@container flex min-w-0 flex-1 flex-col" data-testid="work-review">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-4 pt-6 pb-6 sm:px-6">
        <div className="space-y-2">
          {titled ? <h1 className="text-xl font-medium tracking-tight text-balance wrap-anywhere">{item.title}</h1> : null}
          {/* One line from tablet up: long names shorten, so no separator is left at the end of a line. */}
          <InlineMeta className="min-h-[29px] text-sm sm:flex-nowrap sm:*:last:shrink-0">
            <span className="text-foreground flex min-w-0 items-center gap-1.5 font-medium">
              <AgentMark slug={item.agent} hint />
              <span className="max-sm:wrap-anywhere sm:truncate" title={agentDisplayName(item.agent)}>{agentDisplayName(item.agent)}</span>
              {item.source === 'slack' && <SlackLogoIcon aria-label="Slack" />}
            </span>
            <span className="whitespace-nowrap">{timeAgo(item.createdAt, locale)}</span>
            {onOpenSession ? <OpenSession label={tPage('openSession')} name={sessionTitle} onClick={onOpenSession} /> : null}
            <ReassignReview
              projectId={projectId}
              itemId={item.id}
              work={work}
              status={item.status}
              editable={!!canAct}
              disabled={act.isPending || !!draft}
            />
          </InlineMeta>
        </div>
        <div className="space-y-3 outline-none" ref={preview} tabIndex={-1}>
          {files.length > 1 && files.length <= MAX_TABS && (
            <Tabs value={file.path} onValueChange={(value) => show(revision, { path: value })}>
              <TabsList size="sm" className="max-w-full overflow-x-auto">
                {files.map((candidate) => (
                  <TabsTrigger key={candidate.path} value={candidate.path} title={candidate.path} className="max-w-64">
                    <ReviewFile file={candidate} />
                    {read.has(fileKey(candidate.path)) && <CheckIcon className="shrink-0" />}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
          <div className={cn('grid min-w-0 gap-4', compare && '@2xl:grid-cols-2')}>
            {compare && (
              <div className="min-w-0 space-y-2">
                <p className="text-muted-foreground text-sm">
                  {t('version', { number: revision - 1 })}
                </p>
                {before ? <WorkPreview projectId={projectId} file={before} /> : <p>{t('newFile')}</p>}
              </div>
            )}
            <div ref={activePreview} key={currentKey} className="min-w-0 space-y-2">
              {compare && <p className="text-sm">{t('version', { number: revision })}</p>}
              <WorkPreview
                file={file}
                projectId={projectId}
                onStatus={onStatus}
                anchor={activeDraft?.anchor ?? mark}
                onMark={
                  feedbackAllowed
                    ? (anchor) =>
                        setDraft((prev) =>
                          prev && prev.anchor.path === anchor.path && prev.revision === revision
                            ? { ...prev, anchor }
                            : prev,
                        )
                    : undefined
                }
              />
            </div>
          </div>
          <div className="flex min-h-[29px] flex-wrap items-center gap-2">
            <span className="text-muted-foreground text-sm tabular-nums">
              {t('version', { number: revision })}
            </span>
            {earlier && (
              <Button variant="ghost" size="sm" aria-pressed={compare} onClick={() => setCompare(!compare)}>
                {compare ? t('hideComparison') : t('compare')}
              </Button>
            )}
            <div className="ms-auto flex max-w-full min-w-0 items-center gap-1 @2xl:max-w-1/2">
              {files.length > MAX_TABS ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" className="text-muted-foreground min-w-0" aria-label={file.path} title={file.path}>
                      <ReviewFile file={file} />
                      <CaretDownIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-w-[min(24rem,85vw)]">
                    {files.map((candidate) => (
                      <DropdownMenuItem
                        key={candidate.path}
                        aria-label={candidate.path}
                        onSelect={() => show(revision, { path: candidate.path })}
                      >
                        <ReviewFile file={candidate} />
                        {read.has(fileKey(candidate.path)) && <CheckIcon className="ms-auto shrink-0" />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : files.length > 1 ? null : (
                <span className="text-muted-foreground inline-flex min-w-0 text-sm" title={file.path}>
                  <ReviewFile file={file} />
                </span>
              )}
              {kind !== 'video' && kind !== 'audio' && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('expand')}
                  onClick={() => setExpanded(true)}
                >
                  <ArrowsOutSimpleIcon />
                </Button>
              )}
            </div>
          </div>
          {!draft && canAct && !inspected && files.length > 1 && (
            <p className="text-muted-foreground text-xs" role="status">{t('allFiles')}</p>
          )}
          {/* Beside the work, the activity already says it. */}
          {requested?.feedback && !activityTarget && (
            <div className="border-border space-y-1 border-s-2 ps-3 text-sm" data-testid="prior-feedback">
              <Button
                variant="link"
                className="h-auto max-w-full text-start whitespace-normal wrap-anywhere"
                onClick={() => show(requested.revision, requested.anchor)}
              >
                {t('version', { number: requested.revision })}
                {requestedPlace && ' · ' + requestedPlace}
              </Button>
              <blockquote className="whitespace-pre-wrap wrap-anywhere">{requested.feedback}</blockquote>
            </div>
          )}
          {latest && item.detail.note && (
            <p className="text-sm whitespace-pre-wrap wrap-anywhere">{item.detail.note}</p>
          )}
          {next && <p className="text-sm text-pretty wrap-anywhere">{next}</p>}
          {expanded && file.artifact_id && (
            <WorkPreviewFullScreen projectId={projectId} file={file} onClose={() => setExpanded(false)} />
          )}
          {expanded && !file.artifact_id && (
            <ChangeOutputPreview
              projectId={projectId}
              headRef={file.ref}
              paths={[file.path]}
              index={0}
              onIndexChange={() => {}}
              onClose={() => setExpanded(false)}
            />
          )}
        </div>
        <div className="space-y-3" aria-busy={act.isPending}>
          {!latest && draft && (
            <Button variant="outline" onClick={() => show(work.revision)}>
              {t('latest', { number: work.revision })}
            </Button>
          )}
          {draft && !activeDraft && (
            <Button variant="outline" onClick={() => show(draft.revision, draft.anchor)}>
              {t('draft')}
            </Button>
          )}
          {act.isError && (
            <p role="alert" className="text-destructive text-sm">
              {t('failed')}
            </p>
          )}
          <p role="status" className={cn('text-muted-foreground text-sm empty:hidden', outcome && 'sr-only')}>
            {act.isPending
              ? t('saving')
              : actionEvent && actionEvent.revision === revision && t(`receipt.${actionEvent.kind}`)}
          </p>
        </div>
        {activityTarget === undefined ? activity : activityTarget ? createPortal(activity, activityTarget) : null}
      </div>
      <ReviewActionPill
        onPrev={onPrev}
        onNext={onNext}
        outcome={latest && outcome && (
          <>
            {outcome.kind === 'approve' ? (
              <CheckCircleIcon weight="fill" className={cn('size-4 shrink-0', STATUS_TEXT.success)} />
            ) : outcome.kind === 'reject' ? (
              <ProhibitIcon className={cn('size-4 shrink-0', STATUS_TEXT.warning)} />
            ) : (
              <ArrowCounterClockwiseIcon className={cn('size-4 shrink-0', STATUS_TEXT.warning)} />
            )}
            {t(`receipt.${outcome.kind}`)}
            {outcome.delivery === 'failed' && <span className="text-muted-foreground">{t('delivery.failed')}</span>}
          </>
        )}
        primary={!draft && canAct ? {
          label: t('approve', { number: revision }),
          disabled: act.isPending || !inspected,
          hint: !inspected && files.length > 1 ? t('allFiles') : undefined,
          onClick: () => void submit('approve'),
        } : !draft && canTakeOver ? {
          label: t('takeover'),
          disabled: act.isPending,
          onClick: () => void submit('takeover'),
        } : !draft && !latest ? {
          // A newer version takes the place of Approve. It never swaps itself in: a click meant for the version on screen must not decide another.
          label: t('latest', { number: work.revision }),
          onClick: () => show(work.revision),
        } : null}
        extra={!draft && canAct ? (
          <>
            <Button variant="ghost" aria-label={t('mode.ask')} title={t('mode.ask')} className="px-1.5 @xl:px-3" disabled={act.isPending} onClick={() => start('ask')}>
              <ChatCircleIcon className="@xl:hidden" />
              <span className="hidden @xl:inline">{t('mode.ask')}</span>
            </Button>
            <Button variant="ghost" aria-label={t('mode.changes')} title={t('mode.changes')} className="px-1.5 @xl:px-3" disabled={act.isPending} onClick={() => start('changes')}>
              <ArrowCounterClockwiseIcon className="@xl:hidden" />
              <span className="hidden @xl:inline">{t('mode.changes')}</span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('more')}
                  disabled={act.isPending}
                >
                  <DotsThreeIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => start('comment')}>
                  <ChatTextIcon />
                  {t('mode.comment')}
                </DropdownMenuItem>
                <SnoozeSubmenu snooze={item.snooze} change={snoozing} />
                {titled ? null : (
                  <DropdownMenuItem
                    onSelect={() =>
                      void navigator.clipboard.writeText(reviewItemLink(pathname, item.id)).then(
                        () => successToast(tOutcome('linkCopied')),
                        () => errorToast(tOutcome('copyFailed')),
                      )
                    }
                  >
                    <LinkSimpleIcon />
                    {tOutcome('copyLink')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => start('reject')}>
                  <ProhibitIcon />
                  {t('mode.reject')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ) : null}
        replying={!!activeDraft}
        composer={activeDraft && (
          <div className="bg-popover rounded-xl border p-3 shadow-lg">
            <FeedbackEditor
              activeDraft={activeDraft}
              setDraft={setDraft}
              saving={act.isPending}
              feedbackAllowed={!!feedbackAllowed}
              onSend={() => void submit(activeDraft.mode)}
              onCancel={() => {
                setDraft(null);
                act.reset();
              }}
            />
          </div>
        )}
      />
    </div>
  );
}
