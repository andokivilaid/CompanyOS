/**
 * RevertChangeRequestDialog — confirms Revert on one merged change request.
 *
 * Revert adds one commit to the base branch that takes back what the merge
 * brought in; later commits stay. A refused revert (409: not merged, already
 * reverted, a conflict with later commits, a secret; 403: no merge permission)
 * shows the server's message in place of the question (`PendingConfirmDialog`:
 * the native alert again on iOS, the open dialog on Android).
 * A success closes it with a toast; the hook refetches the session's change
 * requests, so the row then reads "Reverted in commit …".
 */
import * as React from 'react';
import type { ChangeRequest } from '@kortix/sdk';

import { PendingConfirmDialog } from '@/components/kortix/pending-confirm-dialog';
import { useToast } from '@/components/kortix/toast-provider';
import { useRevertChangeRequest } from '@/lib/projects/hooks';

interface RevertChangeRequestDialogProps {
  projectId: string;
  /** The request to revert; null keeps the dialog closed. */
  cr: ChangeRequest | null;
  onClose: () => void;
}

export function RevertChangeRequestDialog({ projectId, cr, onClose }: RevertChangeRequestDialogProps) {
  const toast = useToast();
  const revert = useRevertChangeRequest(projectId);
  const [error, setError] = React.useState<string | null>(null);

  // A new request starts without the last one's refusal.
  React.useEffect(() => setError(null), [cr?.cr_id]);

  const onConfirm = () => {
    if (!cr) return;
    setError(null);
    revert.mutate(cr.cr_id, {
      onSuccess: () => {
        toast.success(`Change request #${cr.number} reverted`);
        onClose();
      },
      onError: (err: Error) => setError(err.message || 'Could not revert the change request.'),
    });
  };

  return (
    <PendingConfirmDialog
      open={!!cr}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      pending={revert.isPending}
      title={cr ? `Revert change request #${cr.number}?` : ''}
      description={
        error ??
        (cr ? `A new commit on ${cr.base_ref} takes back its changes.` : '')
      }
      descriptionError={!!error}
      confirmLabel={revert.isPending ? 'Reverting…' : 'Revert'}
      onConfirm={onConfirm}
    />
  );
}
