'use client';

/**
 * What an agent finished and waits on a person for: the outputs it submitted
 * for review, then the change requests it opened, one at a time in one card
 * with one pager, as the last item of the transcript.
 *
 * It is a card of its own, drawn like the agent's question (`QuestionPrompt`):
 * the "Needs your input" line, a header band, the body, then the decisions. It
 * never shares a box with the chat input. The transcript keeps the turn's own
 * card as the record; this one is the ask, and it leaves once the item is
 * decided, here or anywhere else, once the person closes it, or once they send
 * their next message (`review-card-store.ts`). Opening an item shows it over the page, so
 * nobody leaves the chat to look at the work.
 */

import type { ApiReviewItem } from '@kortix/sdk';
import { CaretDownIcon, CaretLeftIcon, CaretRightIcon, XIcon } from '@phosphor-icons/react';
import { lazy, Suspense, useId, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { openReviewItemHere } from '../../internal/stores/review-item-store';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Hint } from '../../primitives/hint';
import { InlineMeta } from '../../primitives/inline-meta';
import { Skeleton } from '../../primitives/skeleton';
import { Textarea } from '../../primitives/textarea';
import { successToast } from '../../primitives/toast';
import { RiskBadge } from '../../files/project/components/risk-badge';
import { useReviewItemById } from '../../files/project/hooks/use-review-items';
import { useWorkVerdict } from '../../files/project/hooks/use-work-verdict';
import { NEEDS_INPUT_PRIMARY_BUTTON, NeedsInputStatus } from './needs-input-status';
import { ChangeRequestAsk, type WaitingChangeRequest } from './session-change-request-prompt';

const ReviewItemOverPage = lazy(() =>
  import('../../workspace/review/review-item-over-page').then((m) => ({ default: m.ReviewItemOverPage })),
);
const WorkThumb = lazy(() => import('../../workspace/review/work-thumb').then((m) => ({ default: m.WorkThumb })));

/** An output that waits: its Review id and title. `item` when the list already read it; else the card reads it. */
export interface WaitingOutput {
  id: string;
  title: string;
  item?: ApiReviewItem;
}

type Waiting =
  | { key: string; title: string; output: WaitingOutput }
  | { key: string; title: string; request: WaitingChangeRequest };

export function SessionReviewPrompt({
  projectId,
  outputs,
  requests,
  onOpenChange,
  onHide,
}: {
  projectId: string;
  /** Submitted outputs that wait on this person. */
  outputs: readonly WaitingOutput[];
  /** Change requests that wait on a person. */
  requests: readonly WaitingChangeRequest[];
  /** Opens a request's full diff over the page. */
  onOpenChange: (crId: string) => void;
  /** Closes the card. What it asked about still waits in Needs you and Review. */
  onHide: () => void;
}) {
  const t = useTranslations('sessionUi.changeRequest');
  const tWork = useTranslations('hardcodedUi.reviewWork');
  const tCommon = useTranslations('common');
  const tQuestion = useTranslations('questionPrompt');
  const waiting = useMemo<Waiting[]>(
    () => [
      ...outputs.map((output) => ({ key: `output:${output.id}`, title: output.title, output })),
      ...requests.map((request) => ({ key: `change:${request.cr_id}`, title: request.title, request })),
    ],
    [outputs, requests],
  );
  const [currentKey, setCurrentKey] = useState(waiting[0]?.key);
  const [collapsed, setCollapsed] = useState(false);
  // A host with no workspace shell around the chat: the card opens the item itself.
  const [openId, setOpenId] = useState<string | null>(null);
  const panelId = useId();

  // The card stays on the item it shows when a newer one arrives: a decision must
  // never move to another item under the cursor. Only a settled one gives way.
  const index = Math.max(0, waiting.findIndex((item) => item.key === currentKey));
  const current = waiting[index];
  if (current && current.key !== currentKey) setCurrentKey(current.key);
  if (!current) return null;
  const total = waiting.length;
  const isOutput = 'output' in current;
  const ask = isOutput ? tWork('approveAsk') : t('approveAsk');
  const open = () => {
    if (!isOutput) onOpenChange(current.request.cr_id);
    else if (!openReviewItemHere(projectId, current.output.id)) setOpenId(current.output.id);
  };

  return (
    <section
      aria-label={ask}
      data-testid="session-review-prompt"
      data-cr-id={isOutput ? undefined : current.request.cr_id}
      data-review-id={isOutput ? current.output.id : undefined}
      className="w-full"
    >
      <NeedsInputStatus ask="review" />
      <div className="bg-background w-full overflow-hidden rounded-xl border wrap-anywhere">
        <div className={cn('bg-muted/50 pt-1.5 pr-1.5 pb-3 pl-4', !collapsed && 'border-b')}>
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            {total > 1 ? (
              <span className="-ml-1.5 flex items-center tabular-nums">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={index === 0}
                  aria-label={tCommon('back')}
                  onClick={() => setCurrentKey(waiting[index - 1]!.key)}
                >
                  <CaretLeftIcon />
                </Button>
                <span aria-live="polite" className="px-0.5">
                  {tQuestion('position', { current: index + 1, total })}
                </span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={index === total - 1}
                  aria-label={tCommon('next')}
                  onClick={() => setCurrentKey(waiting[index + 1]!.key)}
                >
                  <CaretRightIcon />
                </Button>
              </span>
            ) : null}
            <span className="min-w-0 truncate">{ask}</span>
            <Button
              variant="ghost"
              size="icon"
              // Open is its resting state: no pressed fill beside the ×.
              className="ml-auto not-hover:aria-expanded:bg-transparent"
              aria-label={collapsed ? tQuestion('expand') : tQuestion('minimize')}
              aria-expanded={!collapsed}
              aria-controls={panelId}
              onClick={() => setCollapsed((value) => !value)}
            >
              <CaretDownIcon
                className={cn('duration-normal transition-transform ease-out motion-reduce:transition-none', collapsed && '-rotate-90')}
              />
            </Button>
            <Hint side="top" label={t('hideCard')}>
              <Button variant="ghost" size="icon" className="-ml-2" aria-label={t('hideCard')} onClick={onHide}>
                <XIcon />
              </Button>
            </Hint>
          </div>
          <button
            type="button"
            onClick={open}
            className="text-foreground line-clamp-2 max-w-full cursor-pointer pr-2.5 text-left text-sm font-medium text-pretty hover:underline"
          >
            {current.title}
          </button>
        </div>
        <div id={panelId} hidden={collapsed}>
          {isOutput ? (
            <OutputAsk key={current.key} projectId={projectId} output={current.output} onOpen={open} />
          ) : (
            <ChangeRequestAsk key={current.key} projectId={projectId} request={current.request} onOpen={open} />
          )}
        </div>
      </div>
      {openId ? (
        <Suspense fallback={null}>
          <ReviewItemOverPage projectId={projectId} itemId={openId} onChange={setOpenId} />
        </Suspense>
      ) : null}
    </section>
  );
}

/**
 * One submitted output: a picture of it, what the agent says it is, and the
 * verdict. One file is approved from here. Several files, or a high risk one,
 * open first: a person approves a version they looked at.
 */
export function OutputAsk({ projectId, output, onOpen }: { projectId: string; output: WaitingOutput; onOpen: () => void }) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tDeck = useTranslations('hardcodedUi.reviewDeck');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tCommon = useTranslations('common');
  const read = useReviewItemById(projectId, output.id, !output.item);
  const item = output.item ?? read.data;
  const work = item?.metadata?.work;
  const [note, setNote] = useState<string | null>(null);
  const noteId = useId();
  const verdict = useWorkVerdict(projectId, output.id, (row) => {
    setNote(null);
    const event = row.metadata.work?.events.at(-1);
    if (event) successToast(t(`receipt.${event.kind}`));
  });
  const file = work?.files[0];
  const title = item?.title ?? output.title;
  const summary = item?.summary?.trim();
  const canAct = work?.can_act === true;
  // Decided here or elsewhere: the list drops it on its next read.
  const locked = verdict.isPending || (!!item && item.status !== 'needs_you' && item.status !== 'waiting');
  const openFirst = !work || work.files.length > 1 || item?.risk === 'high';

  const sendNote = () => {
    const feedback = note?.trim();
    if (!feedback || !work) return;
    void verdict.send({ revision: work.revision, verdict: 'changes', feedback });
  };

  return (
    <div aria-busy={locked || undefined} className="@container flex flex-col">
      <div className="flex min-w-0 items-start gap-3 px-4 py-3">
        {file ? (
          // The button covers the picture and never holds it: a document's preview has buttons of its own.
          <div className="bg-muted relative aspect-video max-h-[18svh] w-24 shrink-0 overflow-hidden rounded-lg border @md:w-48">
            <Suspense fallback={<Skeleton className="absolute inset-0 rounded-none" />}>
              <WorkThumb projectId={projectId} file={file} />
            </Suspense>
            <button
              type="button"
              onClick={onOpen}
              aria-label={t('openNamed', { name: title })}
              className="focus-visible:ring-ring absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            />
          </div>
        ) : !item && !read.isError ? (
          <Skeleton className="aspect-video max-h-[18svh] w-24 shrink-0 rounded-lg @md:w-48" />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {summary && summary !== title ? (
            <p className="text-foreground line-clamp-3 text-sm text-pretty">{summary}</p>
          ) : null}
          <InlineMeta className="mt-1 tabular-nums empty:hidden">
            {work && work.revision > 1 ? <span>{t('version', { number: work.revision })}</span> : null}
            {work && work.files.length > 1 ? <span>{tChange('files', { count: work.files.length })}</span> : null}
            {item?.risk === 'high' ? <RiskBadge risk="high" /> : null}
          </InlineMeta>
        </div>
      </div>

      {verdict.isError ? (
        <p role="alert" className="text-destructive px-4 pb-3 text-sm">
          {t('notSaved')}
        </p>
      ) : null}

      {note !== null ? (
        <form
          className="flex flex-col gap-2 px-4 pb-3"
          onSubmit={(event) => {
            event.preventDefault();
            sendNote();
          }}
        >
          <label htmlFor={noteId} className="sr-only">
            {tDeck('whatShouldChange')}
          </label>
          <Textarea
            id={noteId}
            autoFocus
            maxLength={2000}
            value={note}
            disabled={locked}
            placeholder={tDeck('whatShouldChange')}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setNote(null);
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) sendNote();
            }}
            className="bg-background min-h-16"
          />
          <div className="flex justify-end gap-1">
            <Button
              type="button"
              variant="ghost"
              disabled={locked}
              onClick={() => {
                setNote(null);
                verdict.reset();
              }}
            >
              {tCommon('cancel')}
            </Button>
            <Button type="submit" className={NEEDS_INPUT_PRIMARY_BUTTON} disabled={locked || !note.trim()}>
              {t('mode.changes')}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex items-center gap-1 border-t px-2 py-2">
          {openFirst ? null : (
            <Button variant="ghost" onClick={onOpen}>
              {tChange('open')}
            </Button>
          )}
          {canAct ? (
            <Button variant="ghost" disabled={locked} onClick={() => setNote('')}>
              {t('mode.changes')}
            </Button>
          ) : null}
          {openFirst ? (
            <Button className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)} onClick={onOpen}>
              {tOutcome('review')}
            </Button>
          ) : canAct ? (
            <Button
              className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)}
              disabled={locked}
              onClick={() => void verdict.send({ revision: work.revision, verdict: 'approve' })}
            >
              {t('approveWork')}
            </Button>
          ) : (
            <p className="text-muted-foreground ml-auto px-2 text-xs">{t('waitingForReviewer')}</p>
          )}
        </div>
      )}
    </div>
  );
}
