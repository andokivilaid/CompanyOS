/**
 * A confirm for an action that runs a mutation (archive a workspace, revert a
 * change request). The caller decides the title / description, which is where
 * an error message replaces the question.
 *
 * iOS: the native alert (`showNativeConfirm`, owner request 2026-12-08, native
 * iOS confirms). A native alert closes on any tap, so it cannot stay up while
 * the action runs. Instead: `open` shows it; the action runs with no overlay;
 * a failure (`descriptionError` set while still open) shows the alert again
 * with the error as its message, so the user can retry or cancel. A success
 * clears `open` and the caller toasts.
 *
 * Android: an `AlertDialog` that stays open while `pending`: Cancel and the
 * system dismiss are disabled until the mutation settles.
 */
import * as React from 'react';

import { showNativeConfirm, usesNativeConfirm } from '@/components/kortix/confirm-dialog';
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
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';

interface PendingConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** An in-flight action keeps the dialog up and both buttons disabled (Android). */
  pending: boolean;
  /** A string on iOS: the native alert shows text only. */
  title: string;
  /** One short line, or none. An error message replaces it. */
  description?: string;
  /** The description is an error message: destructive color, and iOS shows the alert again. */
  descriptionError?: boolean;
  confirmLabel: string;
  /** Overrides the default 'Cancel' (callers pass their translated label). */
  cancelLabel?: string;
  confirmVariant?: 'default' | 'destructive';
  onConfirm: () => void;
}

export function PendingConfirmDialog(props: PendingConfirmDialogProps) {
  return usesNativeConfirm() ? <NativePendingConfirm {...props} /> : <PendingAlertDialog {...props} />;
}

function NativePendingConfirm({
  open,
  onOpenChange,
  pending,
  title,
  description,
  descriptionError,
  confirmLabel,
  cancelLabel,
  confirmVariant,
  onConfirm,
}: PendingConfirmDialogProps) {
  // 'idle': nothing shown. 'shown': the alert is up. 'running': the user
  // tapped the action and the alert closed; only a failure shows it again.
  const phase = React.useRef<'idle' | 'shown' | 'running'>('idle');
  // The latest props, for the alert's button handlers.
  const latest = React.useRef({ onOpenChange, onConfirm });
  React.useEffect(() => {
    latest.current = { onOpenChange, onConfirm };
  });

  React.useEffect(() => {
    if (!open) {
      phase.current = 'idle';
      return;
    }
    const firstShow = phase.current === 'idle';
    const failed = phase.current === 'running' && !pending && !!descriptionError;
    if (!firstShow && !failed) return;
    phase.current = 'shown';
    showNativeConfirm({
      title,
      description,
      confirmLabel,
      cancelLabel,
      destructive: confirmVariant === 'destructive',
      onCancel: () => {
        phase.current = 'idle';
        latest.current.onOpenChange(false);
      },
      onConfirm: () => {
        phase.current = 'running';
        latest.current.onConfirm();
      },
    });
  }, [open, pending, descriptionError, title, description, confirmLabel, cancelLabel, confirmVariant]);

  return null;
}

function PendingAlertDialog({
  open,
  onOpenChange,
  pending,
  title,
  description,
  descriptionError,
  confirmLabel,
  cancelLabel = 'Cancel',
  confirmVariant = 'default',
  onConfirm,
}: PendingConfirmDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        // Keep the dialog up until an in-flight action settles.
        if (!next && pending) return;
        onOpenChange(next);
      }}>
      <AlertDialogContent portalHost={OVERLAY_PORTAL_HOST} className="rounded-3xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? (
            <AlertDialogDescription className={descriptionError ? 'text-destructive' : undefined}>
              {description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild disabled={pending}>
            <Button variant="secondary" size="lg" className="rounded-full">
              <Text>{cancelLabel}</Text>
            </Button>
          </AlertDialogCancel>
          <Button
            variant={confirmVariant}
            size="lg"
            className="rounded-full"
            disabled={pending}
            onPress={onConfirm}>
            <Text>{confirmLabel}</Text>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
