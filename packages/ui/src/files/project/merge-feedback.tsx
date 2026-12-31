'use client';

/**
 * What every merge surface does with the server's answer, in one place: the
 * Review Center, the change dialog and the session's result card.
 *
 * - `useMergeFeedback().report(error, …)` turns a refused merge or revert
 *   into its sentence (`merge-failure.ts`). A request that ran out of
 *   time does not vanish: it shows "Still merging…" and reads the change
 *   again until the write settles.
 * - `useUndoMerge()` asks once ("Undo restores the files. It cannot take back
 *   a trigger that already ran."), then reverts the merge through the revert
 *   route (`revertChangeRequest`). `undoAction` is the merge success toast's
 *   **Undo merge** link.
 */

import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  errorToast,
  infoToast,
  progressToast,
  successToast,
  type ToastAction,
} from '../../primitives/toast';
import { fetchChangeRequest, type ChangeRequest } from './api/change-requests';
import { useProjectContext } from './context';
import { useRevertChangeRequest } from './hooks/use-change-requests';
import { mergeFailure, type MergeFailure, type MergeFailureAction, type MergeOp } from './merge-failure';

/** How long a failure toast stays up: a display time, not motion. */
export const FAILURE_TOAST_MS = 10_000;

/** How often, and how many times, a timed-out write reads its change again. */
const SETTLE_INTERVAL_MS = 3_000;
const SETTLE_ATTEMPTS = 10;

export type MergeFailureHandlers = Partial<Record<MergeFailureAction, () => void>>;

/** The change a toast or a confirm names. */
export interface MergeTarget {
  crId: string;
  number?: number | null;
  title?: string;
}

const entityOf = (target: MergeTarget) => ({
  label: target.number != null ? `#${target.number} ${target.title ?? ''}`.trim() : (target.title ?? ''),
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read the change until `settled` holds, up to `attempts` reads. True when it
 * settled; false when the reads ran out or failed every time. While the change
 * says its merge runs (`merging`), the count starts again; once it no longer
 * says so, the merge ended without landing: false at once.
 */
export async function waitForChangeRequest(
  read: () => Promise<{ change_request: ChangeRequest }>,
  settled: (cr: ChangeRequest) => boolean,
  { attempts = SETTLE_ATTEMPTS, sleep = () => wait(SETTLE_INTERVAL_MS) } = {},
): Promise<boolean> {
  let merging = false;
  for (let left = attempts; left > 0; left -= 1) {
    await sleep();
    try {
      const { change_request } = await read();
      if (settled(change_request)) return true;
      if (change_request.merging) left = attempts + 1;
      else if (merging) return false;
      merging = change_request.merging === true;
    } catch {
      // A failed read is not an answer: read again.
    }
  }
  return false;
}

/** Whether `op` has landed on `cr`. */
const landed: Record<MergeOp, (cr: ChangeRequest) => boolean> = {
  merge: (cr) => cr.status === 'merged',
  undo: (cr) => Boolean(cr.revert),
};

type Translate = (key: string, values?: Record<string, string | number>) => string;

/**
 * The success line of a write that landed: its own words per operation, never
 * the "Still …" sentence a timed-out request showed while it waited.
 * `tChange` is `sessionUi.changeRequest`, `tUndo` is `hardcodedUi.reviewUndo`.
 */
export function landedTitle(op: MergeOp, number: number | null | undefined, tChange: Translate, tUndo: Translate) {
  const numbered = number != null;
  if (op === 'undo') return numbered ? tUndo('undoneToast', { number }) : tUndo('undoneToastUnnumbered');
  return numbered ? tChange('mergedToast', { number }) : tUndo('mergedToastUnnumbered');
}

export function useMergeFeedback() {
  const t = useTranslations('hardcodedUi.mergeFailure');
  const tChangeRaw = useTranslations('sessionUi.changeRequest');
  const tUndoRaw = useTranslations('hardcodedUi.reviewUndo');
  const success = (op: MergeOp, number: number | null | undefined) =>
    landedTitle(
      op,
      number,
      (key, values) => tChangeRaw(key as never, values as never),
      (key, values) => tUndoRaw(key as never, values as never),
    );
  const ctx = useProjectContext();
  const projectId = ctx?.projectId ?? '';

  /**
   * Show what a refused write means. `onSettled` runs when the list should be
   * read again: someone else acted, the work already landed, or a timed-out
   * write finished. `onLanded` runs when the write turned out to succeed.
   * `settled` is null unless the request ran out of time; then it resolves
   * true when the write landed after all.
   */
  function report(
    error: unknown,
    {
      op = 'merge',
      target,
      handlers,
      onSettled,
      onLanded,
    }: {
      op?: MergeOp;
      target: MergeTarget;
      handlers?: MergeFailureHandlers;
      onSettled?: () => void;
      onLanded?: () => void;
    },
  ): { failure: MergeFailure; settled: Promise<boolean> | null } {
    const failure = mergeFailure(error, op, (key, values) => t(key as never, values as never));
    const entity = entityOf(target);
    if (failure.kind === 'pending') {
      const id = `merge-settle-${op}-${target.crId}`;
      progressToast(failure.title, { id, description: failure.description, entity });
      const settled = waitForChangeRequest(() => fetchChangeRequest(projectId, target.crId), landed[op]);
      void settled.then((done) => {
        onSettled?.();
        if (done) {
          onLanded?.();
          successToast(success(op, target.number), { id, entity });
        } else {
          errorToast(t('notFinished'), { id, description: t('notFinishedHint'), entity, duration: FAILURE_TOAST_MS });
        }
      });
      return { failure, settled };
    }
    if (failure.kind === 'landed') {
      onSettled?.();
      onLanded?.();
      successToast(success(op, target.number), { entity });
      return { failure, settled: null };
    }
    if (failure.kind === 'stale') onSettled?.();
    const run = failure.action ? handlers?.[failure.action] : undefined;
    const actions: ToastAction[] | undefined =
      run && failure.actionLabel ? [{ label: failure.actionLabel, onClick: run }] : undefined;
    (failure.kind === 'stale' ? infoToast : errorToast)(failure.title, {
      description: failure.description,
      entity,
      duration: FAILURE_TOAST_MS,
      actions,
    });
    return { failure, settled: null };
  }

  return { report };
}

/**
 * Undo merge for one surface. Render `confirm` once; call `requestUndo(target)`
 * from a button or a toast link. `onChanged` runs after the revert lands (the
 * caller reads its list again).
 */
export function useUndoMerge({ onChanged }: { onChanged?: () => void } = {}) {
  const t = useTranslations('hardcodedUi.reviewUndo');
  const revert = useRevertChangeRequest();
  const { report } = useMergeFeedback();
  const [target, setTarget] = useState<MergeTarget | null>(null);
  const [pending, setPending] = useState<{ crId: string; op: 'undo' } | null>(null);

  const undo = (next: MergeTarget) => {
    setTarget(null);
    setPending({ crId: next.crId, op: 'undo' });
    revert.mutateAsync(next.crId).then(
      () => {
        successToast(next.number != null ? t('undoneToast', { number: next.number }) : t('undoneToastUnnumbered'), {
          entity: entityOf(next),
        });
        onChanged?.();
      },
      (error: unknown) => report(error, { op: 'undo', target: next, onSettled: onChanged }).settled,
    ).then((settled: unknown) => {
      // A timed-out write keeps its button busy until the change settles.
      if (settled instanceof Promise) void settled.finally(() => setPending(null));
      else setPending(null);
    });
  };

  /** The merge success toast's link: it opens the same confirm. */
  function undoAction(next: MergeTarget): ToastAction {
    return { label: t('undoMerge'), onClick: () => setTarget(next) };
  }

  const confirm = (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(open) => !open && setTarget(null)}
      title={
        target?.number != null ? t('confirmTitle', { number: target.number }) : t('confirmTitleUnnumbered')
      }
      description={t('confirmDescription')}
      confirmLabel={t('undoMerge')}
      onConfirm={() => target && undo(target)}
      isPending={revert.isPending}
    />
  );

  return {
    requestUndo: setTarget,
    undoAction,
    confirm,
    /** The change whose revert is in flight. */
    pending,
  };
}
