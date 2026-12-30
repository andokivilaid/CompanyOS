'use client';

import { useMemo, type DragEvent } from 'react';

import { desktopHasFiles } from '../../internal/lib/desktop';
import { dragOut, type FileTarget } from './file-operations';
import { useFileAction } from './file-action';

/**
 * Drag a file out of the desktop app, onto the desktop, a folder or an email.
 * The page's own drag stops and the system's takes over once the file is on
 * this computer. No props in a browser: nothing there is draggable.
 */
export function useDragOut(target: FileTarget) {
  const run = useFileAction();
  const { path, name, source } = target;
  return useMemo(() => {
    if (!desktopHasFiles() || !source.read) return {};
    return {
      draggable: true,
      onDragStart: (event: DragEvent) => {
        event.preventDefault();
        let up = false;
        const release = () => {
          up = true;
        };
        window.addEventListener('pointerup', release, { once: true, capture: true });
        run(() => dragOut({ path, name, source }, () => up).finally(() => window.removeEventListener('pointerup', release, true)));
      },
    };
  }, [path, name, source, run]);
}
