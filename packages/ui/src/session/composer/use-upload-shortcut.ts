import { type RefObject, useEffect, useRef } from 'react';

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);

/**
 * ⌘U (Ctrl+U elsewhere) opens the file picker of this composer.
 *
 * Fires only when focus is inside the composer that owns `anchorRef`, or on
 * nothing at all (the page body), so a second composer on the page (a side
 * panel) does not open its picker too. The browser's own ⌘U / Ctrl+U (view
 * source) is suppressed only when the shortcut is ours to take.
 */
export function useUploadShortcut(anchorRef: RefObject<HTMLElement | null>, onUpload: () => void, enabled = true) {
  const onUploadRef = useRef(onUpload);
  useEffect(() => {
    onUploadRef.current = onUpload;
  }, [onUpload]);
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // A `keydown` can arrive with no `key`, whatever the type says.
      if (event.key?.toLowerCase() !== 'u' || event.shiftKey || event.altKey) return;
      if (!(IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      const anchor = anchorRef.current;
      if (!anchor) return;
      // The composer: the nearest ancestor of the button row that holds the editor.
      let root: HTMLElement | null = anchor;
      while (root && !root.querySelector('.kortix-composer-editor')) root = root.parentElement;
      const active = document.activeElement;
      const ours = !active || active === document.body || (root ? root.contains(active) : false);
      if (!ours) return;
      event.preventDefault();
      onUploadRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [anchorRef, enabled]);
}
