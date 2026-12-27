'use client';

import type { ChangeRequest } from '@kortix/sdk';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { successToast } from '../../../primitives/toast';
import { useRevertChangeRequest } from '../hooks/use-change-requests';

interface ChangeRequestRevertButtonProps {
  cr: ChangeRequest;
  /** `canRevertChangeRequest`: whether to show the Revert trigger now. */
  canRevert: boolean;
  /** Wraps the trigger in the caller's chrome (a footer bar); the default is the bare button. */
  renderTrigger?: (trigger: ReactNode) => ReactNode;
}

/**
 * Revert for a merged change request: one new commit on its base branch that
 * takes back what the merge brought in.
 *
 * The first click asks. A refused revert (409: not merged, already reverted,
 * a conflict with later commits, a secret; 403: no merge permission) keeps the
 * dialog open with the server's message, which says what to do.
 *
 * The caller renders this for every merged request and passes `canRevert`.
 * Only the trigger follows it: a refusal reads the request again, and when
 * another person reverted it first that read turns `canRevert` false while
 * the dialog still shows the message. The dialog stays until it is closed.
 */
export function ChangeRequestRevertButton({ cr, canRevert, renderTrigger }: ChangeRequestRevertButtonProps) {
  const t = useTranslations('sessionUi.changeRequest');
  const revert = useRevertChangeRequest();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onConfirm = () => {
    setError(null);
    revert.mutate(cr.cr_id, {
      onSuccess: () => {
        setConfirming(false);
        successToast(t('revertedToast', { number: cr.number }));
      },
      onError: (err) => setError(err.message || t('revertFailed')),
    });
  };

  const trigger = (
    <Button
      variant="outline"
      disabled={revert.isPending}
      onClick={() => {
        setError(null);
        setConfirming(true);
      }}
    >
      {t('revert')}
    </Button>
  );

  return (
    <>
      {canRevert ? (renderTrigger ? renderTrigger(trigger) : trigger) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!revert.isPending) setConfirming(open);
        }}
        title={t('revertTitle', { number: cr.number })}
        description={
          <>
            <p>{t('revertDescription', { branch: cr.base_ref })}</p>
            {error ? (
              <p role="alert" className="text-destructive mt-2">
                {error}
              </p>
            ) : null}
          </>
        }
        confirmLabel={t('revert')}
        onConfirm={onConfirm}
        isPending={revert.isPending}
        // The read after a refusal can show the request reverted by another
        // person: the message stays, and a second click sends nothing.
        confirmDisabled={!canRevert}
      />
    </>
  );
}
