'use client';

/**
 * One change request as the card at the end of the chat draws it
 * (`SessionReviewPrompt` holds the card, its header and its pager).
 *
 * Merge, Ask for changes (a note to this session's agent) and Dismiss show
 * only to a person the API lets use them. A high-risk change opens its diff
 * instead of merging from here, and one with conflicts offers to resolve them.
 */

import { replyToChangeRequest, type ChangeRequest } from '@kortix/sdk';
import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Textarea } from '../../primitives/textarea';
import { errorToast, successToast, type ToastAction } from '../../primitives/toast';
import { RiskBadge } from '../../files/project/components/risk-badge';
import { useRequestChangesOnChangeRequest } from '../../files/project/hooks/use-change-requests';
import { useUndoMerge, type MergeTarget } from '../../files/project/merge-feedback';
import { riskReasonLines } from '../../files/project/risk-copy';
import { useChangeRequestDecision } from '../outcomes/use-change-request-decision';
import { NEEDS_INPUT_PRIMARY_BUTTON } from './needs-input-status';

const UndoMergeContext = createContext<((target: MergeTarget) => ToastAction) | null>(null);

/**
 * Holds the Undo merge confirm above the card: the card unmounts when
 * its request merges, and the toast's Undo opens the confirm after that.
 */
export function UndoMergeHost({ children }: { children: ReactNode }) {
  const undo = useUndoMerge();
  return (
    <UndoMergeContext.Provider value={undo.undoAction}>
      {children}
      {undo.confirm}
    </UndoMergeContext.Provider>
  );
}

/** The agent's one-sentence report (`kortix cr open --summary`), when it gave one. */
function reportedSummary(cr: Partial<ChangeRequest>): string | null {
  const outcome = cr.metadata?.outcome as { summary?: unknown } | null | undefined;
  return typeof outcome?.summary === 'string' && outcome.summary.trim() ? outcome.summary.trim() : null;
}

/** A request as a list names it; the card reads the rest itself. */
export type WaitingChangeRequest = Pick<ChangeRequest, 'cr_id' | 'title'> & Partial<ChangeRequest>;

export function ChangeRequestAsk({
  projectId,
  request,
  reply = false,
  onWriting,
  onOpen,
}: {
  projectId: string;
  request: WaitingChangeRequest;
  /** The note is a plain reply to the agent, not a recorded request for changes. */
  reply?: boolean;
  /** A note is being written, or no longer is. */
  onWriting?: (writing: boolean) => void;
  onOpen: () => void;
}) {
  const t = useTranslations('sessionUi.changeRequest');
  const tReview = useTranslations('hardcodedUi.reviewV2');
  const tDeck = useTranslations('hardcodedUi.reviewDeck');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tCommon = useTranslations('common');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const undoAction = useContext(UndoMergeContext);
  if (!undoAction) throw new Error('ChangeRequestAsk needs an UndoMergeHost above it');
  const { cr, open, diff, preview, conflicts, risk, controls, merging, busy, onMerge, onClose, onResolve } =
    useChangeRequestDecision({ projectId, crId: request.cr_id, undoAction });
  const requestChanges = useRequestChangesOnChangeRequest();
  const [note, setNote] = useState<string | null>(null);
  const writing = note !== null;
  useEffect(() => onWriting?.(writing), [writing, onWriting]);
  const noteId = useId();
  const tPage = useTranslations('hardcodedUi.reviewPage');
  const tWork = useTranslations('hardcodedUi.reviewWork');
  const [replying, setReplying] = useState(false);
  const noteLabel = reply ? tPage('reply') : tReview('composer.changes');
  const notePlaceholder = reply ? tWork('chatPlaceholder') : tDeck('whatShouldChange');

  const shown: WaitingChangeRequest = cr ?? request;
  const hasConflicts = conflicts.length > 0;
  // Settled here or elsewhere: the list drops it on its next read.
  const locked = busy || requestChanges.isPending || replying || (cr !== null && !open);
  const summary = reportedSummary(shown);
  const facts = [
    shown.number != null ? t('number', { number: shown.number }) : null,
    diff ? t('files', { count: diff.files_changed }) : null,
    hasConflicts ? t('conflicts', { count: conflicts.length }) : null,
  ].filter(Boolean);

  const sendNote = () => {
    const feedback = note?.trim();
    if (!feedback) return;
    if (reply) {
      setReplying(true);
      void replyToChangeRequest(projectId, request.cr_id, { mode: 'ask', text: feedback })
        .then(() => {
          setNote(null);
          successToast(tWork('delivery.sent'));
        })
        .catch((error: Error) => errorToast(error.message))
        .finally(() => setReplying(false));
      return;
    }
    requestChanges.mutate(
      { crId: shown.cr_id, feedback },
      {
        onSuccess: () => {
          setNote(null);
          successToast(tI18nComplete.raw('text99764404a562'));
        },
        onError: (error) => errorToast(error.message),
      },
    );
  };

  return (
    <div aria-busy={locked || undefined} className="flex flex-col">
      <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
        {summary && summary !== shown.title ? (
          <p className="text-foreground line-clamp-3 text-sm text-pretty">{summary}</p>
        ) : null}
        <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
          <span>{facts.join(' · ')}</span>
          {diff ? (
            <span className="inline-flex gap-1.5">
              <span className="text-kortix-green">+{diff.additions}</span>
              <span className="text-kortix-red">−{diff.deletions}</span>
            </span>
          ) : null}
          {risk ? (
            <RiskBadge
              risk={risk.level}
              reason={riskReasonLines(risk, (key, values) => tRisk(key as never, values as never))[0]}
            />
          ) : null}
        </div>
      </div>

      {note !== null ? (
        <form
          className="flex flex-col gap-2 px-4 pb-3"
          onSubmit={(event) => {
            event.preventDefault();
            sendNote();
          }}
        >
          <label htmlFor={noteId} className="sr-only">
            {notePlaceholder}
          </label>
          <Textarea
            id={noteId}
            autoFocus
            value={note}
            disabled={locked}
            placeholder={notePlaceholder}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setNote(null);
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) sendNote();
            }}
            className="bg-background min-h-16"
          />
          <div className="flex justify-end gap-1">
            <Button type="button" variant="ghost" disabled={locked} onClick={() => setNote(null)}>
              {tCommon('cancel')}
            </Button>
            <Button type="submit" className={NEEDS_INPUT_PRIMARY_BUTTON} disabled={locked || !note.trim()}>
              {noteLabel}
            </Button>
          </div>
        </form>
      ) : controls.canMerge || controls.canClose ? (
        <div className="flex items-center gap-1 border-t px-2 py-2">
          {controls.canClose ? (
            <Button variant="ghost" disabled={locked} onClick={onClose}>
              {t('close')}
            </Button>
          ) : null}
          {/* A reply goes to the session that made the change: with none there is nobody to answer. */}
          {controls.canRequestChanges && !(reply && cr && !cr.origin_session_id) ? (
            <Button variant="ghost" disabled={locked} onClick={() => setNote('')}>
              {noteLabel}
            </Button>
          ) : null}
          {!controls.canMerge ? null : hasConflicts ? (
            <Button className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)} disabled={locked} onClick={onResolve}>
              {t('resolveConflict')}
            </Button>
          ) : risk?.level === 'high' ? (
            <Button className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)} disabled={locked} onClick={onOpen}>
              {tOutcome('review')}
            </Button>
          ) : (
            <Button
              className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)}
              disabled={locked || !preview?.can_merge}
              onClick={onMerge}
            >
              {merging ? t('merging') : t('merge')}
            </Button>
          )}
        </div>
      ) : controls.known ? (
        <p className="text-muted-foreground border-t px-4 py-2.5 text-xs">{t('waitingOnOthers')}</p>
      ) : null}
    </div>
  );
}
