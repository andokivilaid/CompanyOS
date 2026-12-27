/**
 * The app's one confirmation (COR-151) for a destructive or two-button choice.
 *
 * iOS: the native alert (`Alert.alert` → `UIAlertController`). The owner asked
 * for it on 2026-12-08: a confirm reads like the rest of
 * iOS ("Delete “Notes”?" · Cancel · a red Delete). `dialog` renders nothing.
 * Android: the RNR `AlertDialog` below, unchanged (design.md → Confirmations).
 *
 * `useConfirmDialog()` gives a screen an imperative `confirm({...})` plus the
 * `dialog` element the screen renders once, anywhere in its tree:
 *
 *   const { confirm, dialog } = useConfirmDialog();
 *   confirm({ title: 'Delete “API_KEY”?', confirmLabel: 'Delete', destructive: true, onConfirm });
 *   return <>…{dialog}</>;
 *
 * Copy: the title is a question that names the object, the description is one
 * short line or none, the action is one verb that matches the title, and Cancel
 * is always there.
 *
 * Android footer: a `secondary` Cancel pill · the action pill (`destructive` or
 * `default`), both `size="lg" rounded-full`. The dialog closes before
 * `onConfirm` runs; the action reports its own result (`useToast`). The last
 * request stays rendered while the dialog animates closed, so the text does
 * not blank mid-fade. The dialog portals into `OVERLAY_PORTAL_HOST` by default,
 * so a confirm asked from inside a bottom sheet draws above the sheet. A screen
 * inside a React Native `Modal` (its own native window) mounts a `PortalHost`
 * in the modal and passes its name.
 */

import * as React from 'react';
import { Alert, Keyboard, Platform } from 'react-native';

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';

export interface ConfirmRequest {
  title: string;
  description?: string;
  /** The action pill's label, e.g. "Delete". */
  confirmLabel: string;
  /** Default "Cancel". */
  cancelLabel?: string;
  /** Destructive action pill (red). Default false: the primary pill. */
  destructive?: boolean;
  onConfirm: () => void;
}

/**
 * The iOS native confirm: Cancel (the `cancel` style, on the left) · the action
 * (red when `destructive`). `onCancel` runs on Cancel; iOS alerts have no other
 * way to close.
 */
export function showNativeConfirm(request: ConfirmRequest & { onCancel?: () => void }): void {
  Alert.alert(request.title, request.description || undefined, [
    { text: request.cancelLabel ?? 'Cancel', style: 'cancel', onPress: request.onCancel },
    {
      text: request.confirmLabel,
      style: request.destructive ? 'destructive' : 'default',
      onPress: request.onConfirm,
    },
  ]);
}

/** True where confirms use the native alert (iOS). Read at call time, not at import. */
export function usesNativeConfirm(): boolean {
  return Platform.OS === 'ios';
}

export function useConfirmDialog(options?: { portalHost?: string }): {
  confirm: (request: ConfirmRequest) => void;
  dialog: React.ReactElement;
} {
  const [open, setOpen] = React.useState(false);
  const [request, setRequest] = React.useState<ConfirmRequest | null>(null);

  const confirm = React.useCallback((next: ConfirmRequest) => {
    // A confirm has no text field, and the keyboard would cover it.
    Keyboard.dismiss();
    if (usesNativeConfirm()) {
      showNativeConfirm(next);
      return;
    }
    setRequest(next);
    setOpen(true);
  }, []);

  const handleConfirm = React.useCallback(() => {
    setOpen(false);
    request?.onConfirm();
  }, [request]);

  const dialog = usesNativeConfirm() ? (
    <></>
  ) : (
    <AlertDialog open={open} onOpenChange={setOpen}>
      {/* pt-5 under the title's 28pt line box reads as the same 24pt as pb-6;
          gap-6 parts the text from the buttons, gap-3 parts the buttons. */}
      <AlertDialogContent
        className="gap-6 rounded-3xl pb-6 pt-5"
        portalHost={options?.portalHost ?? OVERLAY_PORTAL_HOST}>
        <AlertDialogHeader>
          <AlertDialogTitle>{request?.title ?? ''}</AlertDialogTitle>
          {request?.description ? (
            <AlertDialogDescription>{request.description}</AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-3">
          {/* A plain Button, not AlertDialogCancel asChild: the primitive's
              outline classes merged over `secondary` and drew a bordered
              white pill. */}
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full"
            onPress={() => setOpen(false)}>
            <Text>{request?.cancelLabel ?? 'Cancel'}</Text>
          </Button>
          <Button
            variant={request?.destructive ? 'destructive' : 'default'}
            size="lg"
            className="rounded-full"
            onPress={handleConfirm}>
            <Text>{request?.confirmLabel ?? ''}</Text>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { confirm, dialog };
}
