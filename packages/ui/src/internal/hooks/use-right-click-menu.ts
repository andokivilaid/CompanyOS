'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

type Point = { getBoundingClientRect: () => DOMRect };

/** The system's own menu fits better on these: a link, a picture, a field, or text the person selected. */
function keepsOwnMenu(event: MouseEvent): boolean {
  if ((event.target as Element | null)?.closest('a[href]:not([data-bot-row]), img, video, input, textarea, [contenteditable="true"]')) return true;
  return !!window.getSelection()?.toString();
}

/**
 * A row's ⋯ menu also opens where the person right-clicks the row. `row`: the
 * selector of the row around the ⋯ button. Give `ref` to that button, `anchor`
 * to the menu's content, and `open`/`onOpenChange` to the menu.
 */
export function useRightClickMenu(row: string) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Point | undefined>(undefined);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const node = ref.current?.closest(row);
    if (!node) return;
    const onContextMenu = (event: Event) => {
      const mouse = event as MouseEvent;
      if (mouse.defaultPrevented || keepsOwnMenu(mouse)) return;
      mouse.preventDefault();
      const at = new DOMRect(mouse.clientX, mouse.clientY, 0, 0);
      setAnchor({ getBoundingClientRect: () => at });
      setOpen(true);
    };
    node.addEventListener('contextmenu', onContextMenu);
    return () => node.removeEventListener('contextmenu', onContextMenu);
  }, [row]);
  const onOpenChange = useCallback((next: boolean) => {
    // Opened by its button: the menu hangs from the button again.
    if (next) setAnchor(undefined);
    setOpen(next);
  }, []);
  return { ref, open, anchor, onOpenChange };
}
