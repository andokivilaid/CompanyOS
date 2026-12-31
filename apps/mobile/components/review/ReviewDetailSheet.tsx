/**
 * ReviewDetailSheet — one review item, with the verdicts its kind offers.
 *
 * One sheet: the item's title, a Details group of aligned label · value rows
 * (`reviewDetailRows`), then one body per kind:
 * - change: what changed, the agent's checks, then its Files — one row per
 *   changed file with its +/− counts, no diff drawn. A file row pushes that
 *   file's diff inside the sheet (`ReviewFileDiff`, virtualized; Back returns),
 *   and "Open on web" opens the change request on kortix.com (Jay, 2026-09-27:
 *   the whole diff in the sheet stalled the device).
 * - approval: each connector call with its arguments. Arguments the viewer may
 *   not see are named as hidden, never shown as empty.
 * - decision: the question and its options. Choosing one answers.
 * - output: the agent's note, a text preview, a link to the live preview.
 * - batch: the finished items, one sign-off.
 *
 * A change leads with its result in one sentence (the agent's outcome
 * summary, else the title; the title muted under it when they differ), and
 * its "What changed" lists the outputs as file rows (`change-outputs.ts`). A
 * row opens the file full screen as it is on the change's head
 * (`ChangeOutputPreviewSheet`, pushed over this sheet).
 *
 * A change shows its risk under the title: a badge (signal bars and "Medium
 * risk") and the reason sentence (`review-risk.ts`, web's `risk-copy.ts`).
 *
 * A change offers Merge and Request changes, side by side, in the footer; its
 * Dismiss is the sheet's last row instead (Jay, 2026-09-21 / 2026-09-27). Dismiss
 * is neither red nor confirmed: it pushes "Why didn't this need you?" (an
 * optional reason and note), then closes, and its toast carries Undo, which
 * reopens the change request. While its merge preview reports conflicts, Merge reads
 * "Resolve conflicts" (Jay, 2026-09-27): it closes the sheet, opens the
 * session that opened the change — never a new one — and sends it the
 * resolve prompt (`change-request-recovery.ts`). A change opened by hand with
 * no session (`origin_session_id` null) has no session to open: the button
 * shows disabled. An agent's change always records its session. Merging a change rated medium or high,
 * and running or denying a connector call, confirms — the native alert on iOS, an `AlertDialog` on
 * Android — only after the sheet has closed: never two overlays at once (design.md). "Request changes" asks
 * for its text in the sheet. `planReviewVerdict` picks the call.
 *
 * Review v2 (web parity): a change with a session shows the reply composer
 * (Ask · Ask for changes) instead of the footer's Request changes; the agent's
 * choices are numbered rows; the risk badge opens a Low/Medium/High sheet for
 * a viewer who may merge; a low-risk merge goes at once and its toast offers
 * Undo merge (dev's revert route).
 *
 * The verdict row is the sheet's pinned footer (`SheetFooter`), so Merge
 * stays on screen over a long change. The scroll content pads by its height.
 *
 * Each verdict shows only for a viewer who holds the leaves its route asserts
 * (KRTX-1720, `reviewVerdictAllowed` in `@kortix/sdk`, the rule the web inbox
 * reads too), from one `useCans` probe: Merge needs project.write +
 * project.gitops.merge; Request changes, Dismiss, a decision's answer and every
 * native verdict need project.write + project.review.act. A failed merge
 * toasts one sentence for its code that says nothing was merged
 * (`merge-error.ts`). A built-in member
 * gets none of them, and an unresolved probe offers none. A connector call
 * shows Approve and Deny to the viewer the API lets decide it (a project
 * manager or the session's launcher; `canResolve`). Anyone else reads who
 * decides it, under the Waiting segment (KRTX-1724). Resolve conflicts
 * takes Merge's place, so only a viewer who may merge gets it; a reviewer who
 * may not hands the conflicts back with Request changes.
 */
import * as React from 'react';
import { View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetFooter, SheetScrollView, type SheetFooterProps } from '@/components/kortix/sheet-parts';
import {
  REVIEW_CONTROL_ACTIONS,
  isSuggestionReviewStale,
  reviewItemTarget,
  reviewVerdictAllowed,
  type ChangeRequestDismissInput,
  type ChangeRequestReplyMode,
  type ReviewItem,
  type ReviewVerdict,
} from '@kortix/sdk';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useCans } from '@kortix/sdk/react';
import { useColorScheme } from 'nativewind';
import { NATIVE_SHEET_AVAILABLE } from '@/components/kortix/native-sheet';

import { showNativeConfirm, usesNativeConfirm } from '@/components/kortix/confirm-dialog';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal, useCloseThen, useSheetSurface, useContentSheetBottomInset, type SheetRef } from '@/components/kortix/sheet';
import { SheetBackButton } from '@/components/kortix/sheet-push';
import { useToast } from '@/components/kortix/toast-provider';
import { ReviewFileDiff } from '@/components/review/ReviewFileDiff';
import { ChangeOutputPreviewSheet } from '@/components/review/ChangeOutputPreviewSheet';
import { RiskSignal } from '@/components/review/RiskSignal';
import { ReviewChoices, ReviewReplyComposer } from '@/components/review/ReviewTalk';
import { DismissReasonSheet, RiskLevelSheet } from '@/components/review/ReviewPickSheets';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CaretDownIcon, ChatsTeardropIcon, GlobeIcon, XCircleIcon, XIcon } from '@/lib/icons';
import { Icon } from '@/components/ui/icon';
import {
  useChangeRequestDiff,
  useChangeRequestMergePreview,
  useReopenChangeRequest,
  useRevertChangeRequest,
} from '@/lib/projects/hooks';
import {
  alsoRevertedNumbers,
  apiErrorCode,
  canReplyOn,
  changeChoices,
  isMergeChoice,
  isUnrated,
  riskRefusalKey,
  type SettableRisk,
} from '@/lib/review/review-v2';
import { useReplyToChangeRequest, useSetChangeRequestRisk } from '@/lib/review/use-review-v2';
import { reviewVerdictErrorText } from '@/lib/review/merge-error';
import { riskLevelKey, riskReasonLine } from '@/lib/review/review-risk';
import { hasMergeConflicts, resolveConflictsPrompt } from '@/lib/review/change-request-recovery';
import { changeRequestWebUrl, reviewDetailRows, splitFilePath } from '@/lib/review/review-detail';
import { changeHeadRef, outputPreviewList } from '@/lib/review/change-outputs';
import { ReviewBody } from '@/components/review/ReviewItemBody';
import {
  reviewKindLabel,
  reviewVerdictLabel,
  reviewVerdictError,
  reviewVerdictToast,
  verdictNeedsConfirm,
  verdictNeedsFeedback,
} from '@/lib/review/review-meta';
import { planReviewVerdict, reviewVerdictsFor, type ReviewedAccept } from '@/lib/review/review-verdict';
import { invalidateReviewItems, useReviewedAccept, useReviewVerdict } from '@/lib/review/use-review';
import { openLink } from '@/lib/utils/open-link';
import { useSessionPromptRequestStore } from '@/stores/session-prompt-request-store';
import { approvalWaitingWhoKey, approvalWaitsOnOthers } from '@/lib/session/connector-handoff';

function approvalHasPreview(item: ReviewItem): boolean {
  const action = item.kind === 'approval' ? item.detail.actions[0] : undefined;
  return !!action && (action.reviewComplete === true || action.argsPreview.length > 0 ||
    Object.keys(action.resolvedPreview ?? {}).length > 0);
}

interface ReviewDetailSheetProps {
  projectId: string;
  item: ReviewItem | null;
  requireLiveApproval?: boolean;
  onApprovalResolved?: (itemId: string) => void;
  /** The sheet finished closing. */
  onDismiss?: () => void;
  /**
   * Opens the thread the item came from. Omit it where that thread is already
   * on screen (the thread's own change request cards): the row then hides.
   */
  onOpenSession?: (sessionId: string) => void;
  /** Opened from a list: a Back control in the title row returns to it. */
  onBack?: () => void;
}

interface PendingVerdict {
  item: ReviewItem;
  verdict: ReviewVerdict;
  /** A change's accept: the revision of the diff on screen at the Merge tap (A6.9). */
  reviewed?: ReviewedAccept;
}

/** `Button size="lg"` is 44pt. 12pt above the pinned verdict row. */
const PILL = 44;
const FOOTER_TOP = 12;
const VERDICT_PILL_CLASS = 'h-auto min-h-11 min-w-0 flex-1 rounded-full px-2 py-2';
const VERDICT_LABEL_CLASS = 'min-w-0 shrink text-center';

/**
 * The pinned verdict row, always one row, the primary on the right (thumb
 * side): Request changes · Approve. Dismiss is not a third pill: it is the
 * round ✕ that leads the row, the quiet way out (Jay, 2026-11-23). Three
 * stacked full-width pills read as a form, not a decision.
 */
function VerdictFooter({
  footerProps,
  item,
  verdicts,
  bottomPadding,
  onLayout,
  onVerdict,
  conflicted,
  originSessionId,
  resolveConflicts,
}: {
  footerProps: SheetFooterProps;
  item: ReviewItem;
  verdicts: ReviewVerdict[];
  bottomPadding: number;
  onLayout: (event: LayoutChangeEvent) => void;
  onVerdict: (verdict: ReviewVerdict) => void;
  conflicted: boolean;
  originSessionId: string | null | undefined;
  resolveConflicts: () => void;
}) {
  // The sheet's own surface: none on the iOS 26 native glass.
  const background = useSheetSurface() ?? undefined;
  // `verdicts` lists the primary first. Dismiss is always the round ✕, even
  // alone (a decision answers from its option rows).
  const dismiss = verdicts.includes('dismiss') ? ('dismiss' as const) : null;
  const rest = verdicts.filter((verdict) => verdict !== dismiss);
  const primary = rest[0];
  const pills = [...rest].reverse();
  return (
    <SheetFooter {...footerProps}>
      <View
        className="shrink-0 flex-row items-stretch gap-3 px-4"
        onLayout={onLayout}
        style={{ backgroundColor: background, paddingTop: FOOTER_TOP, paddingBottom: bottomPadding }}>
        {dismiss ? (
          <Button
            variant="secondary"
            size="icon-lg"
            className="self-center rounded-full"
            onPress={() => onVerdict(dismiss)}
            accessibilityLabel={reviewVerdictLabel(item.kind, dismiss)}>
            <Icon as={XIcon} size={18} className="text-foreground" />
          </Button>
        ) : null}
        {pills.map((verdict) => {
          // A conflicted change cannot merge: its primary resolves instead.
          const resolves = conflicted && verdict === 'approve';
          return (
            <Button
              key={verdict}
              variant={verdict === primary ? 'default' : 'secondary'}
              size="lg"
              className={VERDICT_PILL_CLASS}
              disabled={resolves && !originSessionId}
              onPress={() => (resolves ? resolveConflicts() : onVerdict(verdict))}>
              <Text className={VERDICT_LABEL_CLASS}>
                {resolves ? 'Resolve conflicts' : reviewVerdictLabel(item.kind, verdict)}
              </Text>
            </Button>
          );
        })}
      </View>
    </SheetFooter>
  );
}

/** The verdict's confirm title: the verb and the item it acts on. */
function verdictConfirmTitle(confirming: PendingVerdict): string {
  return `${reviewVerdictLabel(confirming.item.kind, confirming.verdict)} “${confirming.item.title}”?`;
}

/** The verdict's confirm: it opens from `onDismiss`, after the sheet has
 * closed. Cancel sends nothing and presents the sheet again. iOS shows the
 * native alert; Android the `AlertDialog`. */
function ConfirmVerdictDialog({
  confirming,
  onSend,
  onOpenChange,
}: {
  confirming: PendingVerdict | null;
  /** Sends the verdict as the tap queued it, with what that tap captured. */
  onSend: (pending: PendingVerdict) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  // A change's Merge names its number and why it is not low risk (web parity):
  // "Merge #146?" · "It is rated high risk: Contains a password or key."
  const merge = confirming?.item.kind === 'change' && confirming.verdict === 'approve' ? confirming.item : null;
  const reason = merge ? riskReasonLine(merge) : null;
  const title = merge
    ? merge.detail.number != null
      ? t('review.v2.mergeConfirm.title', { number: merge.detail.number })
      : t('review.v2.mergeConfirm.titleNoNumber')
    : confirming
      ? reviewVerdictLabel(confirming.item.kind, confirming.verdict)
      : '';
  const description = merge
    ? isUnrated(merge)
      ? t('review.v2.mergeConfirm.notRated')
      : reason
        ? t('review.v2.mergeConfirm.high', { reason: t(reason.key, reason.values) })
        : t('review.v2.mergeConfirm.highNoReason')
    : (confirming?.item.title ?? '');
  const cancelLabel = merge ? t('review.v2.mergeConfirm.cancel') : 'Cancel';
  const confirmLabel = merge
    ? t('review.v2.mergeConfirm.merge')
    : confirming
      ? reviewVerdictLabel(confirming.item.kind, confirming.verdict)
      : '';
  const native = usesNativeConfirm();
  // The latest handlers, for the native alert's buttons.
  const handlers = React.useRef({ onSend, onOpenChange });
  React.useEffect(() => {
    handlers.current = { onSend, onOpenChange };
  });
  // The native alert reads the texts when it opens, from this render.
  const texts = React.useRef({ title, description, cancelLabel, confirmLabel });
  texts.current = { title, description, cancelLabel, confirmLabel };

  React.useEffect(() => {
    if (!native || !confirming) return;
    showNativeConfirm({
      title: texts.current.title,
      description: texts.current.description,
      cancelLabel: texts.current.cancelLabel,
      confirmLabel: texts.current.confirmLabel,
      destructive: confirming.verdict !== 'approve',
      onCancel: () => handlers.current.onOpenChange(false),
      onConfirm: () => handlers.current.onSend(confirming),
    });
  }, [native, confirming]);

  if (native) return null;

  return (
    <AlertDialog open={!!confirming} onOpenChange={onOpenChange}>
      <AlertDialogContent className="rounded-3xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button variant="secondary" size="lg" className="rounded-full">
              <Text>{cancelLabel}</Text>
            </Button>
          </AlertDialogCancel>
          <Button
            variant={confirming?.verdict === 'approve' ? 'default' : 'destructive'}
            size="lg"
            className="rounded-full"
            onPress={() => confirming && onSend(confirming)}>
            <Text>{confirmLabel}</Text>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The aligned label · value rows: agent, risk, or a change's number, branch,
 * size and merge state. */
export function DetailRows({ rows }: { rows: ReturnType<typeof reviewDetailRows> }) {
  if (rows.length === 0) return null;
  return (
    <SettingsGroup title="Details">
      {rows.map((row) => (
        <SettingsRow
          key={row.label}
          label={row.label}
          value={row.value}
          // A warning (conflicts) colours its value, not the label.
          valueDestructive={row.warn}
          right={null}
          dense
        />
      ))}
    </SettingsGroup>
  );
}

/** The "what should change?" composer a Request changes verdict opens in
 * place of the footer. */
function RequestChangesComposer({
  feedback,
  onFeedback,
  onCancel,
  onSend,
}: {
  feedback: string;
  onFeedback: (text: string) => void;
  onCancel: () => void;
  onSend: (text: string) => void;
}) {
  return (
    <View className="gap-3">
      <SheetTextInput
        value={feedback}
        onChangeText={onFeedback}
        placeholder="What should change?"
        accessibilityLabel="Requested changes"
        autoFocus
        multiline
      />
      <View className="flex-row items-stretch gap-3">
        <Button variant="secondary" size="lg" className={VERDICT_PILL_CLASS} onPress={onCancel}>
          <Text className={VERDICT_LABEL_CLASS}>Cancel</Text>
        </Button>
        <Button size="lg" className={VERDICT_PILL_CLASS} disabled={!feedback.trim()} onPress={() => onSend(feedback.trim())}>
          <Text className={VERDICT_LABEL_CLASS}>Send to agent</Text>
        </Button>
      </View>
    </View>
  );
}

/** The sheet's handle: open and close, and open on "What should change?". */
export interface ReviewDetailSheetRef extends SheetRef {
  /** Opens with the Request changes composer up (the deck's left swipe). */
  openSendBack: () => void;
  /**
   * Opens only the Merge confirm for `item`, the sheet stays closed (the
   * deck's right swipe on a medium, high or unrated change). Cancel closes it.
   */
  confirmMerge: (item: ReviewItem) => void;
}

export const ReviewDetailSheet = React.forwardRef<
ReviewDetailSheetRef, ReviewDetailSheetProps>(
  ({ projectId, item, onDismiss, onOpenSession, onBack, requireLiveApproval, onApprovalResolved }, ref) => {
    const modalRef = React.useRef<BottomSheetModal>(null);
    const submitting = React.useRef(false);
    const { height } = useWindowDimensions();
    const sheetBottomInset = useContentSheetBottomInset();
    const { colorScheme } = useColorScheme();
    const isDark = colorScheme === 'dark';
    const toast = useToast();
    const { t } = useTranslation();
    const cans = useCans({ projectId }, REVIEW_CONTROL_ACTIONS);
    const queryClient = useQueryClient();
    const reopenMutation = useReopenChangeRequest(projectId);
    const revertMutation = useRevertChangeRequest(projectId);
    const replyMutation = useReplyToChangeRequest(projectId);
    const riskMutation = useSetChangeRequestRisk(projectId);
    const { confirm: confirmUndo, dialog: undoDialog } = useConfirmDialog();
    // Undo merge (dev's revert route): asks once, then reverts. A revert that
    // also undid other requests carried by the same merge names them.
    const undoMerge = React.useCallback(
      (crId: string, number: number | undefined) => {
        confirmUndo({
          title:
            number != null
              ? t('review.v2.undoMerge.confirmTitle', { number })
              : t('review.v2.undoMerge.confirmTitleNoNumber'),
          description: t('review.v2.undoMerge.confirmDescription'),
          confirmLabel: t('review.v2.undoMerge.action'),
          onConfirm: () =>
            revertMutation.mutate(crId, {
              onSuccess: (result) => {
                haptics.success();
                const also = alsoRevertedNumbers(result?.also_reverted);
                toast.success(
                  number != null ? t('review.v2.undoMerge.undone', { number }) : t('review.v2.undoMerge.undoneNoNumber'),
                  also ? { description: t('review.v2.undoMerge.alsoReverted', { numbers: also }) } : undefined,
                );
              },
              onError: (error: Error) => {
                haptics.warning();
                toast.error(error?.message?.trim() ? error.message : t('review.v2.undoMerge.failed'));
              },
            }),
        });
      },
      [confirmUndo, revertMutation, t, toast],
    );
    // A typed "What should change?" note, per item, in memory: a swipe down
    // keeps it, and only a sent request clears it.
    const [drafts, setDrafts] = React.useState<Readonly<Record<string, string>>>({});
    const capture = useReviewedAccept(projectId);
    const verdictMutation = useReviewVerdict(projectId, {
      onSuccess: (input) => {
        submitting.current = false;
        if (input.plan.call === 'resolve_approval') onApprovalResolved?.(input.itemId);
        if (input.verdict === 'changes') {
          setDrafts(({ [input.itemId]: _sent, ...rest }) => rest);
        }
        haptics.success();
        if (input.plan.call === 'merge') {
          // Every merge can be taken back from its toast (web: Undo merge).
          const { changeRequestId } = input.plan;
          toast.success(reviewVerdictToast(input.kind, input.verdict, input.number), {
            action: {
              label: t('review.v2.undoMerge.action'),
              kind: 'undo',
              onPress: () => {
                haptics.tap();
                undoMerge(changeRequestId, input.number);
              },
            },
          });
          return;
        }
        if (input.plan.call !== 'close') {
          toast.success(reviewVerdictToast(input.kind, input.verdict, input.number));
          return;
        }
        // Dismiss is undone from its toast: Undo reopens the change request.
        // Its text is translated, like its Undo.
        const text =
          input.number != null ? t('review.dismissed', { number: input.number }) : t('review.dismissedNoNumber');
        const { changeRequestId } = input.plan;
        toast.success(text, {
          action: {
            label: t('review.undo'),
            kind: 'undo',
            onPress: () => {
              haptics.tap();
              reopenMutation.mutate(changeRequestId, {
                onSuccess: () => invalidateReviewItems(queryClient, projectId),
                onError: () => {
                  haptics.warning();
                  toast.error(t('review.reopenFailed'));
                },
              });
            },
          },
        });
      },
      onError: (error, input) => {
        submitting.current = false;
        haptics.warning();
        // A stale suggestion asks for a second look; a merge says why in one
        // sentence, and that nothing was merged.
        toast.error(
          isSuggestionReviewStale(error) ? reviewVerdictError(error) : reviewVerdictErrorText(t, error, input.plan.call),
        );
      },
    });

    const feedback = item ? (drafts[item.id] ?? '') : '';
    const itemId = item?.id;
    const setFeedback = React.useCallback(
      (text: string) => {
        if (itemId) setDrafts((prev) => ({ ...prev, [itemId]: text }));
      },
      [itemId],
    );
    // The file whose diff is pushed over the details (a change's Files row).
    const [openFile, setOpenFile] = React.useState<string | null>(null);
    const [askingFeedback, setAskingFeedback] = React.useState(false);
    // The outputs the full-screen preview pages through, and the open one.
    const [outputPreview, setOutputPreview] = React.useState<{ paths: string[]; index: number } | null>(null);
    const outputSheetRef = React.useRef<SheetRef>(null);
    // The verdict waiting for its confirm dialog, deferred past the close:
    // the dialog opens from `onDismiss`, after the sheet has closed. The
    // shared close-then slot (a ref, not state: `dismiss()` runs in the same
    // tick as the tap, and gorhom's close animation calls the `onDismiss` it
    // captured then — one that would still read the old, empty state. That
    // stale read dropped every Merge: the confirm never opened and no request
    // went out (Jay, 2026-09-27).
    const { deferAfterClose, takeAfterClose } = useCloseThen<PendingVerdict>();
    const [confirming, setConfirming] = React.useState<PendingVerdict | null>(null);
    // The confirm came from the deck (`confirmMerge`): its Cancel leaves the sheet closed.
    const confirmOnlyRef = React.useRef(false);

    // ── Review v2: reply, choices, risk level, Dismiss with a reason ──
    // The level picked in the risk sheet, shown before the server answers.
    const [pendingRisk, setPendingRisk] = React.useState<SettableRisk | null>(null);
    // The last reply went out (optimistic, from the tap).
    const [sent, setSent] = React.useState(false);
    // The server answered CR_NO_SESSION: no session to reply to, no composer.
    const [noSession, setNoSession] = React.useState(false);
    React.useEffect(() => {
      setPendingRisk(null);
      setSent(false);
      setNoSession(false);
    }, [itemId]);
    const riskSheetRef = React.useRef<SheetRef>(null);
    const dismissSheetRef = React.useRef<SheetRef>(null);

    // True from `present()` until `onDismiss`. `dismiss()` on a sheet that
    // has already closed is not a no-op in gorhom 5: the modal's `unmount()`
    // reset its status to INITIAL, so a second `dismiss()` marks it
    // DISMISSING and registers an unmount with the provider for a sheet that
    // is not there. The Merge confirm used to do exactly that (the sheet had
    // closed before the dialog opened), and the next row tap often opened
    // nothing (Jay, 2026-09-27). Every close goes through `closeSheet`.
    const presentedRef = React.useRef(false);
    const closeSheet = React.useCallback(() => {
      if (!presentedRef.current) return;
      modalRef.current?.dismiss();
    }, []);
    React.useImperativeHandle(ref, () => ({
      open: () => {
        presentedRef.current = true;
        modalRef.current?.present();
      },
      openSendBack: () => {
        setAskingFeedback(true);
        presentedRef.current = true;
        modalRef.current?.present();
      },
      confirmMerge: (target: ReviewItem) => {
        confirmOnlyRef.current = true;
        // The swipe is the decision: it captures the revision of the diff the card shows.
        setConfirming({ item: target, verdict: 'approve', reviewed: capture(target.id, 'approve') });
      },
      close: closeSheet,
    }));

    // Optimistic (Jay, 2026-09-27): the sheet and the confirm close at the tap,
    // and the item moves to Done at once (`useReviewItems` reads the pending
    // verdict). A merge still takes seconds on the server; a failure puts the
    // item back and toasts the server's sentence.
    // `reviewed`: what the Merge tap captured (`useReviewedAccept`). A read of
    // the diff while the confirm is up does not change what the merge names.
    const send = React.useCallback(
      (
        target: ReviewItem,
        verdict: ReviewVerdict,
        text?: string,
        reviewed?: ReviewedAccept,
        dismissal?: ChangeRequestDismissInput,
      ) => {
        if (submitting.current) return;
        const planned = planReviewVerdict(target.id, verdict, text, reviewed);
        if (!planned) return;
        // A dismissal's reason and note go with the close (Review v2).
        const plan = planned.call === 'close' && dismissal ? { ...planned, input: dismissal } : planned;
        if (requireLiveApproval && plan.call === 'resolve_approval') {
          if (item?.id !== target.id || item.status !== 'needs_you' ||
            !reviewVerdictAllowed(item, verdict, cans) ||
            (verdict === 'approve' && (!approvalHasPreview(item) ||
              JSON.stringify(item.detail) !== JSON.stringify(target.detail)))) {
            setConfirming(null);
            toast.error('This approval is no longer available.');
            return;
          }
        }
        submitting.current = true;
        haptics.tap();
        setConfirming(null);
        confirmOnlyRef.current = false;
        closeSheet();
        verdictMutation.mutate({
          itemId: target.id,
          verdict,
          plan,
          kind: target.kind,
          number: target.kind === 'change' ? target.detail.number : undefined,
        });
      },
      [verdictMutation, closeSheet, requireLiveApproval, item, cans, toast],
    );

    const handleVerdict = React.useCallback(
      (verdict: ReviewVerdict) => {
        if (!item) return;
        haptics.tap();
        if (verdictNeedsFeedback(verdict)) {
          setAskingFeedback(true);
          return;
        }
        // The decision is this tap: a change's accept captures the revision of
        // the diff on screen now, and the confirm sends that one.
        const reviewed = capture(item.id, verdict);
        // The server's rating counts until a lower level the person picked is accepted.
        if (
          verdictNeedsConfirm(item.kind, verdict, item.risk, isUnrated(item)) ||
          (pendingRisk !== null && verdictNeedsConfirm(item.kind, verdict, pendingRisk))
        ) {
          deferAfterClose({ item, verdict, reviewed });
          closeSheet();
          return;
        }
        send(item, verdict, undefined, reviewed);
      },
      [item, send, closeSheet, deferAfterClose, pendingRisk, capture],
    );

    const handleDismiss = React.useCallback(() => {
      presentedRef.current = false;
      setAskingFeedback(false);
      setOpenFile(null);
      setOutputPreview(null);
      const queued = takeAfterClose();
      if (queued) {
        confirmOnlyRef.current = false;
        setConfirming(queued);
      }
      onDismiss?.();
    }, [takeAfterClose, onDismiss]);

    const actionable = item?.status === 'needs_you';
    // A connector call this viewer may not decide: the sheet says who does.
    const waitingCall =
      item?.kind === 'approval' && reviewItemTarget(item.id).type === 'connector_call'
        ? item.detail.actions[0]
        : undefined;
    const waitsOnOthers =
      !!item &&
      !!waitingCall &&
      approvalWaitsOnOthers({ status: item.status, canResolve: waitingCall.canResolve });
    // A change's diff (its Files, +/− and each file's lines) and, while it is
    // open, its merge preview (conflicts) — both one request each, cached.
    const crId = item?.kind === 'change' ? (item.detail.crId ?? null) : null;
    // The diff's read pairs the revision an accept names (A6.9).
    const diffQuery = useChangeRequestDiff(
      projectId,
      crId,
      item?.kind === 'change' ? item.detail.advanced?.headRef : undefined,
    );
    const previewQuery = useChangeRequestMergePreview(projectId, crId, actionable);
    const riskReason = item ? riskReasonLine(item) : null;
    const detailRows = React.useMemo(
      () => (item ? reviewDetailRows(item, { diff: diffQuery.data, preview: previewQuery.data }) : []),
      [item, diffQuery.data, previewQuery.data],
    );

    const pushFile = React.useCallback((path: string) => {
      haptics.tap();
      setOpenFile(path);
      // A file's diff reads at full height, as in the session actions sheet.
      modalRef.current?.snapToPosition('100%');
    }, []);
    // A change's outputs read at its head commit; none known, no preview.
    const headRef = item?.kind === 'change' ? changeHeadRef(diffQuery.data, item.detail) : '';
    const previewOutput = React.useCallback(
      (path: string) => {
        if (item?.kind !== 'change') return;
        haptics.tap();
        setOutputPreview(outputPreviewList(diffQuery.data?.files ?? item.detail.advanced.files, path));
        outputSheetRef.current?.open();
      },
      [item, diffQuery.data],
    );
    const popFile = React.useCallback(() => {
      haptics.tap();
      setOpenFile(null);
      modalRef.current?.snapToIndex(0);
    }, []);
    const handleBackPress = React.useCallback(() => {
      if (openFile) popFile();
      else if (onBack) onBack();
      else return false;
      return true;
    }, [openFile, popFile, onBack]);
    // A decision answers from its option rows; its footer holds Dismiss alone.
    // Only the verdicts this viewer may give (KRTX-1720).
    const allows = (verdict: ReviewVerdict) => !!item && reviewVerdictAllowed(item, verdict, cans);
    // The composer replies to the change's session; with it, Ask for changes
    // is its second mode, not a footer pill (web parity).
    const replyAvailable = canReplyOn(item) && !noSession;
    const canAskChanges = item?.kind === 'change' && allows('changes');
    const verdicts = React.useMemo<ReviewVerdict[]>(() => {
      if (!item) return [];
      const offered: ReviewVerdict[] = item.kind === 'decision' ? ['dismiss'] : reviewVerdictsFor(item.kind);
      return offered.filter(
        (verdict) =>
          reviewVerdictAllowed(item, verdict, cans) &&
          !(verdict === 'changes' && item.kind === 'change' && replyAvailable) &&
          (!requireLiveApproval || verdict !== 'approve' || approvalHasPreview(item)),
      );
    }, [item, cans, replyAvailable, requireLiveApproval]);
    const showFooter = !!item && actionable && verdicts.length > 0 && !askingFeedback && !openFile;

    // ── Resolve conflicts (in place of Merge while the preview reports any) ──
    const conflicted = item?.kind === 'change' && hasMergeConflicts(item.status, previewQuery.data);
    const originSessionId = item?.sessionId ?? null;

    // Reply to the change's session. Optimistic: the sent line shows at the
    // tap; a refusal hides it, and the composer puts the text back.
    const sendReply = React.useCallback(
      async (mode: ChangeRequestReplyMode, text: string) => {
        if (!item || item.kind !== 'change' || !item.detail.crId) throw new Error('No change to reply on');
        setSent(true);
        try {
          await replyMutation.mutateAsync({
            crId: item.detail.crId,
            input: {
              mode,
              text,
              client_message_id: `review-${globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36)}`,
            },
          });
          haptics.success();
        } catch (error) {
          setSent(false);
          haptics.warning();
          const { code } = apiErrorCode(error);
          if (code === 'CR_NO_SESSION') {
            setNoSession(true);
            toast.info(t('review.v2.composer.noSession'));
          } else if (code === 'CR_NOT_OPEN') {
            toast.info(t('review.v2.composer.notOpen'));
          } else {
            toast.error(t('review.v2.composer.failed'));
          }
          throw error;
        }
      },
      [item, replyMutation, toast, t],
    );

    // A choice: "Merge it" runs Merge (with its medium/high confirm); any
    // other label asks for changes with the label as the text.
    const choices = changeChoices(item);
    const chooseOption = React.useCallback(
      (index: number) => {
        const choice = choices[index];
        if (!item || !choice) return;
        if (isMergeChoice(choice.label)) {
          if (!allows('approve') || conflicted) {
            toast.info(t('review.v2.choices.cannotMerge'));
            return;
          }
          handleVerdict('approve');
          return;
        }
        if (!canAskChanges) return;
        if (replyAvailable) {
          return sendReply('changes', choice.label).catch(() => undefined);
        }
        // No session to reply to: the old Ask for changes carries the choice.
        send(item, 'changes', choice.label);
      },
      [choices, item, allows, conflicted, canAskChanges, replyAvailable, sendReply, send, handleVerdict, toast, t],
    );

    // The risk level. Optimistic: the chip shows the pick at once; a refusal
    // puts the old level back and says why in one plain sentence.
    const canSetRisk = item?.kind === 'change' && actionable && allows('approve');
    const shownRisk = item?.kind === 'change' ? (pendingRisk ?? item.risk) : undefined;
    const setRisk = React.useCallback(
      (level: SettableRisk) => {
        if (!item || item.kind !== 'change' || !item.detail.crId) return;
        setPendingRisk(level);
        riskMutation.mutate(
          { crId: item.detail.crId, input: { level } },
          {
            // The refetched item carries the level from here on.
            onSuccess: () => setPendingRisk(null),
            onError: (error) => {
              setPendingRisk(null);
              haptics.warning();
              const { code, data } = apiErrorCode(error);
              if (code === 'CR_RISK_OVERRIDE_REFUSED') toast.info(t(riskRefusalKey(data.reason)));
              else if (code === 'CR_HEAD_MOVED') toast.info(t('review.v2.riskRefused.headMoved'));
              else toast.error(t('review.v2.riskRefused.generic'));
            },
          },
        );
      },
      [item, riskMutation, toast, t],
    );

    const resolveConflicts = React.useCallback(() => {
      if (!item || item.kind !== 'change' || !originSessionId) return;
      haptics.tap();
      // The session that opened the change: it takes the request when it
      // mounts (keyed by the project session id) and sends it, or queues it
      // while its agent works. Inside that session (its change request
      // cards pass no `onOpenSession`) the open thread takes it at once.
      useSessionPromptRequestStore.getState().requestSend(
        originSessionId,
        resolveConflictsPrompt({
          number: item.detail.number ?? 0,
          conflictCount: previewQuery.data?.conflicts.length ?? 0,
        }),
      );
      closeSheet();
      onOpenSession?.(originSessionId);
    }, [item, originSessionId, previewQuery.data, onOpenSession, closeSheet]);
    // Content-sized: above the home indicator in the iOS native sheet.
    const footerPadding = Math.max(sheetBottomInset, 16);
    const [measuredFooter, setMeasuredFooter] = React.useState(0);
    const measureFooter = React.useCallback((event: LayoutChangeEvent) => {
      setMeasuredFooter(event.nativeEvent.layout.height);
    }, []);
    // The native footer participates in layout; only gorhom overlays the body.
    const scrollPadding = !showFooter
      ? footerPadding
      : NATIVE_SHEET_AVAILABLE
        ? 8
        : Math.max(measuredFooter, FOOTER_TOP + PILL + footerPadding);

    const renderFooter = React.useCallback(
      (props: SheetFooterProps) =>
        showFooter && item ? (
          <VerdictFooter
            footerProps={props}
            item={item}
            verdicts={verdicts}
            bottomPadding={footerPadding}
            onLayout={measureFooter}
            onVerdict={handleVerdict}
            conflicted={conflicted}
            originSessionId={originSessionId}
            resolveConflicts={resolveConflicts}
          />
        ) : null,
      [showFooter, item, verdicts, footerPadding, measureFooter, handleVerdict, conflicted, originSessionId, resolveConflicts],
    );

    return (
      <>
        <KortixBottomSheetModal
          ref={modalRef}
          title={openFile ? splitFilePath(openFile).name : item ? reviewKindLabel(item.kind) : undefined}
          titleLeading={
            openFile ? (
              <SheetBackButton onPress={popFile} />
            ) : onBack ? (
              <SheetBackButton onPress={onBack} />
            ) : undefined
          }
          onBackPress={handleBackPress}
          enableDynamicSizing
          maxDynamicContentSize={Math.floor(height * 0.9)}
          enablePanDownToClose
          onDismiss={handleDismiss}
          footerComponent={renderFooter}
          keyboardBehavior="interactive"
          keyboardBlurBehavior="restore">
          {openFile ? (
            <ReviewFileDiff
              patch={diffQuery.data?.patch}
              path={openFile}
              isLoading={diffQuery.isLoading}
              isError={diffQuery.isError}
              onRetry={() => void diffQuery.refetch()}
              isDark={isDark}
              bottomInset={footerPadding}
            />
          ) : (
          <SheetScrollView
            style={NATIVE_SHEET_AVAILABLE ? { flexShrink: 1 } : undefined}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 4,
              // Clears the pinned verdict row, or the home indicator without one.
              paddingBottom: scrollPadding,
              gap: 16,
            }}>
            {item ? (
              <>
                {/* The sheet's title row names the kind; this is the item. A
                    change leads with its result (the agent's outcome summary). */}
                <Text variant="large" className="px-2">
                  {item.kind === 'change' ? (item.detail.outcomeSummary ?? item.title) : item.title}
                </Text>
                {item.kind === 'change' &&
                item.detail.outcomeSummary &&
                item.detail.outcomeSummary !== item.title ? (
                  <Text variant="muted" className="-mt-2 px-2">
                    {item.title}
                  </Text>
                ) : null}
                {waitsOnOthers ? (
                  <Text variant="muted" className="px-2">
                    {t(approvalWaitingWhoKey(waitingCall?.resolvers))}
                  </Text>
                ) : null}

                {/* A change's risk: the badge, then why (web's reason line). */}
                {item.kind === 'change' ? (
                  <View className="flex-row flex-wrap items-center gap-2 px-2">
                    {canSetRisk ? (
                      // The chip opens the risk sheet: Low · Medium · High.
                      <Button
                        testID="risk-chip"
                        variant="secondary"
                        size="sm"
                        className="rounded-full"
                        accessibilityLabel={`${t('review.v2.risk.title')}: ${t(riskLevelKey(shownRisk))}`}
                        onPress={() => {
                          haptics.tap();
                          riskSheetRef.current?.open();
                        }}>
                        <RiskSignal risk={shownRisk ?? item.risk} pending={actionable} size="sm" />
                        <Text>{t(riskLevelKey(shownRisk))}</Text>
                        <Icon as={CaretDownIcon} size={12} className="text-muted-foreground" />
                      </Button>
                    ) : (
                      <Badge variant="secondary">
                        <RiskSignal risk={shownRisk ?? item.risk} pending={actionable} size="sm" />
                        <Text>{t(riskLevelKey(shownRisk))}</Text>
                      </Badge>
                    )}
                    {riskReason ? (
                      <Text variant="muted" className="flex-1">
                        {t(riskReason.key, riskReason.values)}
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                {/* The agent's choices, numbered (Review v2). */}
                {choices.length > 0 && !askingFeedback ? (
                  <ReviewChoices choices={choices} onChoose={chooseOption} />
                ) : null}

                <DetailRows rows={detailRows} />

                <ReviewBody
                  projectId={projectId}
                  item={item}
                  onAnswer={send}
                  actionable={actionable && allows('answer')}
                  diff={diffQuery.data}
                  diffLoading={diffQuery.isLoading}
                  diffFailed={diffQuery.isError}
                  onRetryDiff={() => void diffQuery.refetch()}
                  onOpenFile={pushFile}
                  onPreviewOutput={headRef ? previewOutput : undefined}
                  isDark={isDark}
                />

                {/* "What should the agent do next?": Ask, or Ask for changes,
                    to the change's session. Hidden with no session. */}
                {item.kind === 'change' && replyAvailable && !askingFeedback ? (
                  <ReviewReplyComposer
                    canAskChanges={canAskChanges}
                    onSend={sendReply}
                    sent={sent}
                    onTyping={() => setSent(false)}
                    onOpenSession={
                      item.sessionId && onOpenSession
                        ? () => {
                            const sessionId = item.sessionId!;
                            closeSheet();
                            onOpenSession(sessionId);
                          }
                        : undefined
                    }
                  />
                ) : null}

                {/* Where else the item lives: its session, and (a change) the web. */}
                {(item.sessionId && onOpenSession) || item.kind === 'change' ? (
                  <SettingsGroup>
                    {item.sessionId && onOpenSession ? (
                      <SettingsRow
                        icon={ChatsTeardropIcon}
                        label="Open session"
                        onPress={() => {
                          const sessionId = item.sessionId!;
                          closeSheet();
                          onOpenSession(sessionId);
                        }}
                      />
                    ) : null}
                    {item.kind === 'change' ? (
                      <SettingsRow
                        icon={GlobeIcon}
                        label="Open on web"
                        external
                        onPress={() =>
                          void openLink(changeRequestWebUrl(projectId, item)).catch(() => {
                            toast.error('Could not open the link');
                          })
                        }
                      />
                    ) : null}
                  </SettingsGroup>
                ) : null}

                {actionable && askingFeedback ? (
                  <RequestChangesComposer
                    feedback={feedback}
                    onFeedback={setFeedback}
                    onCancel={() => setAskingFeedback(false)}
                    onSend={(text) => send(item, 'changes', text)}
                  />
                ) : null}

                {/* Last in the sheet, alone (Jay, 2026-09-27): dismiss the
                    change request without merging. The `dismiss` verdict
                    closes it (`planReviewVerdict` → `close`) at once, with no
                    confirm and not red: the toast's Undo reopens it. */}
                {item.kind === 'change' && actionable && allows('dismiss') && !askingFeedback ? (
                  <SettingsGroup>
                    <SettingsRow
                      icon={XCircleIcon}
                      label={reviewVerdictLabel('change', 'dismiss')}
                      right={null}
                      onPress={() => {
                        // "Why didn't this need you?" first; the toast still offers Undo.
                        haptics.tap();
                        dismissSheetRef.current?.open();
                      }}
                    />
                  </SettingsGroup>
                ) : null}
              </>
            ) : null}
          </SheetScrollView>
          )}
        </KortixBottomSheetModal>

        {item?.kind === 'change' && headRef ? (
          <ChangeOutputPreviewSheet
            ref={outputSheetRef}
            projectId={projectId}
            headRef={headRef}
            paths={outputPreview?.paths ?? []}
            index={outputPreview?.index ?? 0}
            onIndexChange={(index) => setOutputPreview((prev) => (prev ? { ...prev, index } : prev))}
            onDismiss={() => setOutputPreview(null)}
          />
        ) : null}

        {item?.kind === 'change' ? (
          <>
            <RiskLevelSheet
              ref={riskSheetRef}
              level={shownRisk ?? item.risk}
              setByName={pendingRisk ? null : item.detail.riskOverride?.byName}
              onPick={setRisk}
            />
            <DismissReasonSheet
              ref={dismissSheetRef}
              onDismissChange={(input) => send(item, 'dismiss', undefined, undefined, input)}
            />
          </>
        ) : null}

        {undoDialog}

        <ConfirmVerdictDialog
          confirming={confirming}
          onSend={(pending) => send(pending.item, pending.verdict, undefined, pending.reviewed)}
          onOpenChange={(open) => {
            if (open) return;
            // Cancel: the item is still undecided, so its sheet comes back
            // (not for the deck's swipe: its card is still on top).
            setConfirming(null);
            if (confirmOnlyRef.current) {
              confirmOnlyRef.current = false;
              return;
            }
            presentedRef.current = true;
            modalRef.current?.present();
          }}
        />
      </>
    );
  },
);
ReviewDetailSheet.displayName = 'ReviewDetailSheet';
