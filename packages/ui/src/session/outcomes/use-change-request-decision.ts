'use client';

/**
 * What a change request card shows and does, in one place: the card under a
 * reply (`ChangeRequestLinkCard`) and the card docked on the chat input
 * (`SessionReviewPrompt`). One request, its diff and merge preview, and
 * the decisions the API lets this viewer make on it.
 *
 * The caller owns Undo (`undoAction`): the docked card unmounts when its
 * request merges, and the toast's Undo must still open its confirm then.
 */

import { REVIEW_CONTROL_ACTIONS, changeRequestControlsFrom, isSuggestionReviewStale } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCans } from '../../internal/lib/use-project-can';
import { errorToast, infoToast, successToast, undoToast, type ToastAction } from '../../primitives/toast';
import { useChangeRequestRecovery } from '../../files/project/hooks/use-change-request-recovery';
import {
  useChangeRequest,
  useChangeRequestDiff,
  useChangeRequestMergePreview,
  useCloseChangeRequest,
  useMergeChangeRequest,
  useReopenChangeRequest,
} from '../../files/project/hooks/use-change-requests';
import { FAILURE_TOAST_MS, useMergeFeedback, type MergeTarget } from '../../files/project/merge-feedback';
import { changeRequestRisk } from '../../files/project/risk-copy';

export function useChangeRequestDecision({
  projectId,
  crId,
  poll = true,
  load = true,
  undoAction,
}: {
  projectId: string;
  crId: string;
  /** Read the request again on a timer. */
  poll?: boolean;
  /** Load its diff and merge preview. */
  load?: boolean;
  /** The merge toast's Undo link (`useUndoMerge`). */
  undoAction: (target: MergeTarget) => ToastAction;
}) {
  const t = useTranslations('sessionUi.changeRequest');
  const tCommon = useTranslations('hardcodedUi.i18nComplete');
  const detail = useChangeRequest(crId, { poll });
  const cr = detail.data?.change_request ?? null;
  const open = cr?.status === 'open';
  const preview = useChangeRequestMergePreview(crId, open && load, poll);
  // What it changes: files and lines, the facts a merge decision needs.
  const diff = useChangeRequestDiff(crId, undefined, { enabled: load });
  const merge = useMergeChangeRequest();
  const close = useCloseChangeRequest();
  const reopen = useReopenChangeRequest();
  // The same leaves the dialog and the Review Center read: without them a
  // click would only earn a 403 that reads as a failed merge.
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const controls = {
    ...changeRequestControlsFrom(cans),
    // The verdict's gate in Review (`reviewVerdictAllowed`).
    canRequestChanges:
      cans[PROJECT_ACTIONS.PROJECT_WRITE]?.allowed === true &&
      cans[PROJECT_ACTIONS.PROJECT_REVIEW_ACT]?.allowed === true,
    /** False until the permission probe answers: "may not decide" is not known yet. */
    known: REVIEW_CONTROL_ACTIONS.every((action) => !cans[action]?.isLoading),
  };
  // A merge of this viewer, or one the server still runs (a request that ran out of time, another person's).
  const merging = merge.isPending || cr?.merging === true;
  const { startRecovery, startingCrId } = useChangeRequestRecovery();
  const mergeFeedback = useMergeFeedback();

  const conflicts =
    open && preview.data && !preview.data.is_up_to_date && !preview.data.can_merge ? preview.data.conflicts : [];
  // The stored risk rating, when the server has one for this head.
  const risk = cr && open ? changeRequestRisk(cr) : null;
  const review = reviewHref(projectId);

  // A failure names its change and stays long enough to read.
  const entity = { label: cr ? `#${cr.number} ${cr.title}` : '' };
  const onMerge = () => {
    if (!cr) return;
    const target = { crId: cr.cr_id, number: cr.number, title: cr.title };
    merge.mutate(cr.cr_id, {
      onSuccess: () => successToast(t('mergedToast', { number: cr.number }), { actions: [undoAction(target)] }),
      // Not the suggestion this card showed: nothing merged, and the hook reads it again.
      onError: (error) =>
        isSuggestionReviewStale(error)
          ? errorToast(t('suggestionChanged'), { entity })
          : mergeFeedback.report(error, {
              target,
              handlers: { solve_with_agent: onResolve, try_again: onMerge, dismiss: onClose },
            }),
    });
  };
  // Dismiss closes the request and keeps the work: Undo reopens it.
  const onClose = () => {
    if (!cr) return;
    close.mutate(cr.cr_id, {
      onSuccess: () =>
        undoToast(t('closedToast', { number: cr.number }), {
          undoLabel: tCommon.raw('texta8283ade3185'),
          onUndo: () =>
            reopen.mutate(cr.cr_id, {
              onSuccess: () => infoToast(tCommon.raw('text5d561a1e3f17')),
              onError: () => errorToast(t('reopenFailed'), { entity }),
            }),
        }),
      onError: () => errorToast(t('closeFailed'), { entity, duration: FAILURE_TOAST_MS }),
    });
  };
  const onResolve = () => {
    if (!cr) return;
    void startRecovery(
      {
        crId: cr.cr_id,
        number: cr.number,
        title: cr.title,
        headRef: cr.head_ref,
        baseRef: cr.base_ref,
        originSessionId: cr.origin_session_id,
      },
      { kind: 'merge_conflict', conflicts },
    );
  };

  return {
    cr,
    open,
    diff: diff.data,
    preview: preview.data,
    conflicts,
    risk,
    controls,
    /** The Review page with this request open; null when the host has none. */
    href: review && cr ? `${review.split('?')[0]}?id=cr:${encodeURIComponent(cr.cr_id)}` : null,
    merging,
    busy: merging || close.isPending || startingCrId === crId,
    onMerge,
    onClose,
    onResolve,
  };
}
