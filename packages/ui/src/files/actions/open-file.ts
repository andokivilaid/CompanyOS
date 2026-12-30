'use client';

import { useEffect, useRef } from 'react';

import { isDesktop, setDesktopOpenFile } from '../../internal/lib/desktop';
import { track } from '../../lib/telemetry';
import { infoToast, successToast } from '../../primitives/toast';
import { useTranslations } from '../../i18n';
import { useFileAction } from './file-action';
import { downloadTarget, printFile, type FileTarget } from './file-operations';
import { absoluteFilePath, printKind } from './file-paths';

/** The files on screen, oldest first. The last one opened is what the File menu acts on. */
const open: { tell: () => void }[] = [];

/**
 * This view shows a file: the desktop app's File menu (Download, Download As…,
 * Copy Link, Copy Absolute Path, Print…, full screen) acts on it. Null: no file.
 */
export function useOpenFile(target: FileTarget | null, onFullScreen?: () => void): void {
  const t = useTranslations('fileActions');
  const run = useFileAction();
  const latest = useRef({ target, onFullScreen });
  useEffect(() => {
    latest.current = { target, onFullScreen };
  });
  const shown = target !== null;
  const link = !!target?.link;
  const print = !!target && !!target.source.read && printKind(target.name) !== null;

  useEffect(() => {
    if (!shown || !isDesktop()) return;
    const me = { tell: () => void setDesktopOpenFile({ link, print }) };
    open.push(me);
    me.tell();
    const onCommand = (event: Event) => {
      if (open.at(-1) !== me) return;
      const { target: file, onFullScreen: fullScreen } = latest.current;
      if (!file) return;
      const copy = (text: string, done: string) =>
        run(async () => {
          await navigator.clipboard.writeText(text);
          successToast(done, { compact: true });
        });
      switch ((event as CustomEvent<string>).detail) {
        case 'file-download':
        case 'file-download-as':
          track('deliverable_downloaded', { scope: 'one' });
          return run(() => downloadTarget(file, { saveAs: (event as CustomEvent<string>).detail === 'file-download-as' }));
        case 'file-copy-link':
          return file.link ? copy(new URL(file.link, window.location.origin).href, t('linkCopied')) : undefined;
        case 'file-copy-path':
          return copy(absoluteFilePath(file.path), t('pathCopied'));
        case 'file-print':
          return run(async () => {
            if ((await printFile(file)) === 'opened') infoToast(t('printInApp'), { compact: true });
          });
        case 'file-full-screen':
          return fullScreen?.();
      }
    };
    window.addEventListener('kortix-desktop-command', onCommand);
    return () => {
      window.removeEventListener('kortix-desktop-command', onCommand);
      open.splice(open.indexOf(me), 1);
      // The file under this one is the open one again; with none left the rows turn off.
      const next = open.at(-1);
      if (next) next.tell();
      else void setDesktopOpenFile(null);
    };
  }, [shown, link, print, run, t]);
}
