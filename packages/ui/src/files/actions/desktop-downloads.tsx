'use client';

import { useEffect } from 'react';

import { useTranslations } from '../../i18n';
import { openDesktopFile, revealDesktopFile, type DesktopDownload } from '../../internal/lib/desktop';
import { errorToast, successToast } from '../../primitives/toast';
import { revealKey, useFileAction } from './file-action';
import { rememberDownload } from './kept-downloads';

/** The desktop app's download toasts: the file's name, Open, and Show in Finder. Mount once. */
export function DesktopDownloads() {
  const t = useTranslations('fileActions');
  const run = useFileAction();
  useEffect(() => {
    const onDownload = (event: Event) => {
      const download = JSON.parse((event as CustomEvent<string>).detail) as DesktopDownload;
      if (rememberDownload(download)) {
        run(() => revealDesktopFile(download.id));
        return;
      }
      if (download.state === 'failed') errorToast(t('downloadFailed', { name: download.name }));
      if (download.state !== 'completed') return;
      successToast(t('downloaded', { name: download.name }), {
        duration: 6000,
        actions: [
          ...(download.canOpen ? [{ label: t('open'), onClick: () => run(() => openDesktopFile(download.id)) }] : []),
          { label: t(revealKey()), onClick: () => run(() => revealDesktopFile(download.id)) },
        ],
      });
    };
    window.addEventListener('kortix-desktop-download', onDownload);
    return () => window.removeEventListener('kortix-desktop-download', onDownload);
  }, [run, t]);
  return null;
}
