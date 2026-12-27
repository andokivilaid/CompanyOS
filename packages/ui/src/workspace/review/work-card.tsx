'use client';

import type { ApiReviewFile, ApiReviewWork, ReviewWorkAction } from '@kortix/sdk';
import { ArrowCounterClockwiseIcon, CheckCircleIcon, ProhibitIcon } from '@phosphor-icons/react';
import { useRef, useState } from 'react';

import { useWorkVerdict } from '../../files/project/hooks/use-work-verdict';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { STATUS_TEXT } from '../../primitives/status';
import { infoToast, successToast } from '../../primitives/toast';
import { ChangeOutputPreview } from './change-output-preview';
import { ReviewCard, ReviewNote } from './review-card';
import { reviewFileLabel } from './review-file-label';
import { SnoozeMenu } from './snooze-menu';
import type { ReviewItem } from './types';
import { ReviewFile } from './review-file';
import { WorkPreviewFullScreen } from './work-preview';
import { WorkThumb } from './work-thumb';

type Verdict = ReviewWorkAction['verdict'];
const ANSWERS: readonly string[] = ['approve', 'reject', 'changes'];

/**
 * A submitted output, small enough to answer over any page: what it is, a
 * picture of each file, one box to write in and one main button. Comparing
 * versions, the history and reassigning are on its Review page.
 */
export function WorkCard({
  projectId,
  item,
  work,
  onAnswered,
}: {
  projectId: string;
  item: Extract<ReviewItem, { kind: 'output' }>;
  work: ApiReviewWork;
  /** It was approved, sent back, rejected or snoozed. */
  onAnswered: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  // The version on screen stays when a newer one arrives: nobody approves what they did not see.
  const [revision, setRevision] = useState(work.revision);
  const [note, setNote] = useState('');
  const [asked, setAsked] = useState(false);
  const [opened, setOpened] = useState<ApiReviewFile | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const latest = revision === work.revision;
  const submitted = work.events.find((event) => event.kind === 'submitted' && event.revision === revision);
  const files = latest ? work.files : (submitted?.files ?? []);
  const next = latest ? work.next : submitted?.next;
  const before = work.events.findLast((event) => event.kind === 'changes' && event.revision === revision - 1);
  const answer = work.events.findLast((event) => event.revision === revision && ANSWERS.includes(event.kind));
  const pending = item.status === 'needs_you' || item.status === 'waiting';
  const canAct = latest && pending && !!work.can_act;
  const canTakeOver = latest && pending && !!work.can_takeover;

  const act = useWorkVerdict(projectId, item.id, (row) => {
    const kind = row.metadata.work?.events.at(-1)?.kind;
    setNote('');
    setAsked(kind === 'ask');
    if (!kind || !ANSWERS.includes(kind)) return;
    (kind === 'approve' ? successToast : infoToast)(t(`receipt.${kind as 'approve' | 'reject' | 'changes'}`), { description: item.title });
    onAnswered();
  });
  const send = (verdict: Verdict) => {
    const feedback = note.trim();
    if (!feedback && (verdict === 'changes' || verdict === 'ask')) return field.current?.focus();
    void act.send({ revision, verdict, feedback: feedback || undefined });
  };

  return (
    <ReviewCard
      item={item}
      busy={act.isPending}
      meta={revision > 1 ? <span>{t('version', { number: revision })}</span> : null}
      footer={
        <>
        {canAct ? (
          <ReviewNote
            field={field}
            value={note}
            busy={act.isPending}
            onAsk={() => send('ask')}
            onChange={(value) => {
              setNote(value);
              setAsked(false);
            }}
          />
        ) : null}
        <p role={act.isError ? 'alert' : 'status'} className={cn('text-sm empty:hidden', act.isError ? 'text-destructive' : 'text-muted-foreground')}>
          {act.isError ? t('notSaved') : asked ? t('receipt.ask') : null}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {canAct ? (
            <>
              <span className="-ms-3 me-auto">
                <SnoozeMenu projectId={projectId} itemId={item.id} snooze={item.snooze} disabled={act.isPending} onSnoozed={onAnswered} />
              </span>
              <Button variant="outline" aria-label={t('mode.changes')} disabled={act.isPending} onClick={() => send('changes')}>
                {t('mode.changes')}
              </Button>
              <Button disabled={act.isPending} onClick={() => send('approve')}>
                {t('approveWork')}
              </Button>
            </>
          ) : canTakeOver ? (
            <>
              <span className="text-muted-foreground me-auto text-sm">{t('waitingForReviewer')}</span>
              <Button disabled={act.isPending} onClick={() => send('takeover')}>
                {t('takeover')}
              </Button>
            </>
          ) : !latest ? (
            <Button variant="outline" className="ms-auto" onClick={() => setRevision(work.revision)}>
              {t('latest', { number: work.revision })}
            </Button>
          ) : answer ? (
            <span className="flex items-center gap-2 text-sm">
              {answer.kind === 'approve' ? (
                <CheckCircleIcon weight="fill" className={cn('size-4 shrink-0', STATUS_TEXT.success)} />
              ) : answer.kind === 'reject' ? (
                <ProhibitIcon className={cn('size-4 shrink-0', STATUS_TEXT.warning)} />
              ) : (
                <ArrowCounterClockwiseIcon className={cn('size-4 shrink-0', STATUS_TEXT.warning)} />
              )}
              {t(`receipt.${answer.kind}`)}
              {answer.delivery === 'failed' ? <span className="text-muted-foreground">{t('delivery.failed')}</span> : null}
            </span>
          ) : pending ? (
            <span className="text-muted-foreground text-sm">{t('waitingForReviewer')}</span>
          ) : null}
        </div>
        </>
      }
    >
        {latest && item.detail.note ? <p className="text-sm whitespace-pre-wrap wrap-anywhere">{item.detail.note}</p> : null}
        {next ? <p className="text-sm text-pretty wrap-anywhere">{next}</p> : null}
        {before?.feedback ? (
          <div className="border-border space-y-0.5 border-s-2 ps-3 text-sm" data-testid="prior-feedback">
            <p className="text-muted-foreground">{t('youAsked')}</p>
            <p className="whitespace-pre-wrap wrap-anywhere">{before.feedback}</p>
          </div>
        ) : null}
        {files.length > 0 ? (
          <ul className={cn('grid gap-3', files.length > 1 && 'grid-cols-2')}>
            {files.map((file) => (
              <li key={file.path} className="min-w-0">
                <button
                  type="button"
                  aria-label={t('openNamed', { name: reviewFileLabel(file) })}
                  onClick={() => setOpened(file)}
                  className="group focus-visible:ring-ring block w-full rounded-lg text-left outline-none focus-visible:ring-2"
                >
                  <span className={cn('bg-muted group-hover:border-foreground/25 duration-fast relative block overflow-hidden rounded-lg border transition-colors', files.length > 1 ? 'aspect-4/3' : 'aspect-video')}>
                    <WorkThumb projectId={projectId} file={file} />
                  </span>
                  <span className="text-muted-foreground group-hover:text-foreground duration-fast mt-1.5 flex text-xs transition-colors">
                    <ReviewFile file={file} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      {opened?.artifact_id ? <WorkPreviewFullScreen projectId={projectId} file={opened} onClose={() => setOpened(null)} /> : null}
      {opened && !opened.artifact_id ? (
        <ChangeOutputPreview projectId={projectId} headRef={opened.ref} paths={[opened.path]} index={0} onIndexChange={() => {}} onClose={() => setOpened(null)} />
      ) : null}
    </ReviewCard>
  );
}
