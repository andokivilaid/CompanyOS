'use client';

import { useCallback } from 'react';

import { useTranslations } from '../../i18n';
import { isApplePlatform } from '../../lib/keys';
import { errorToast } from '../../primitives/toast';

/** The word this system uses for its file manager. */
export function revealKey(): 'showInFinder' | 'showInExplorer' | 'showInFolder' {
  if (isApplePlatform()) return 'showInFinder';
  return typeof navigator !== 'undefined' && /Win/.test(navigator.platform) ? 'showInExplorer' : 'showInFolder';
}

/** Run a file action; its failure is one toast that says why. */
export function useFileAction() {
  const t = useTranslations('fileActions');
  return useCallback(
    (work: () => Promise<unknown>) => {
      void work().catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : '';
        errorToast(t('failed'), reason ? { description: reason } : undefined);
      });
    },
    [t],
  );
}
