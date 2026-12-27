'use client';

import { errorToast, successToast } from '@kortix/ui/toast';
import { useShareFolder, useUnshareFolder } from '@kortix/ui/files';
import { useTranslations } from '@/i18n/use-translations';
import { driveAccessRefusal } from '@kortix/sdk';
import { useState } from 'react';

import type { FolderAccessPlan } from './folder-audience';

/**
 * Save a share dialog's plan on `path`. The dialog closes on success
 * (`onDone`) with a toast; a failure keeps it open. With `typed` (the
 * workspace has `path_access` on) a refusal names its cause by its code
 * (`driveAccessRefusal`), and no failure shows the server's raw text.
 * Without it, a failure shows the server's text, as before.
 */
export function useSaveAccess(driveId: string, path: string, typed: boolean) {
  const t = useTranslations('drives');
  const share = useShareFolder();
  const unshare = useUnshareFolder();
  const [saving, setSaving] = useState(false);
  const save = async (plan: FolderAccessPlan, onDone: () => void) => {
    setSaving(true);
    try {
      for (const p of plan.put) await share.mutateAsync({ driveId, path, ...p });
      for (const grantId of plan.remove) await unshare.mutateAsync({ driveId, grantId });
      successToast(t('shared'));
      onDone();
    } catch (err) {
      if (!typed) {
        errorToast(err instanceof Error && err.message ? err.message : t('shareFailed'));
        return;
      }
      const refusal = driveAccessRefusal(err);
      errorToast(
        t('shareFailed'),
        refusal ? { description: t(`refusal.${refusal.code}`, { folders: refusal.folders?.join(', ') ?? '' }) } : undefined,
      );
    } finally {
      setSaving(false);
    }
  };
  return { saving, save };
}
