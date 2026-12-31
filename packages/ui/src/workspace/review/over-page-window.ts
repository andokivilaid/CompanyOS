import { useRef } from 'react';

import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { modalDismissesOnOutsideInteraction, type ModalContentProps } from '../../primitives/modal';

/** The frame of a window over the page. */
export const OVER_PAGE_FRAME = 'flex max-h-[90dvh] min-h-0 w-full flex-col gap-0 space-y-0 overflow-hidden p-0 outline-none';
/** The work and its chat side by side. Nearly the whole screen: a smaller zoom, or its edges travel too far. */
export const OVER_PAGE_WIDE =
  'h-[92dvh] max-h-[92dvh] lg:h-[92dvh] lg:max-w-[min(96vw,100rem)] lg:data-[state=closed]:zoom-out-[0.98] lg:data-[state=open]:zoom-in-[0.98]';
/** The whole app window, edge to edge. */
export const OVER_PAGE_FULL = 'inset-0 h-dvh max-h-none rounded-none! border-0 lg:h-dvh lg:max-h-none lg:max-w-none';
export const CHAT_COLUMN = 'w-[26rem] shrink-0 border-s xl:w-[29rem]';

/** A note or a reply is typed in `content` and not sent. */
export function noteTyped(content: HTMLElement | null): boolean {
  return (
    [...(content?.querySelectorAll('textarea') ?? [])].some((field) => !field.readOnly && field.value.trim() !== '') ||
    [...(content?.querySelectorAll('[contenteditable="true"]') ?? [])].some((field) => !!field.textContent?.trim())
  );
}

/** The window's element, and its rules: Escape and a click outside never discard what is typed, and it opens on what it shows (`data-autofocus`), not on a button. */
export function useOverPageWindow() {
  const content = useRef<HTMLDivElement>(null);
  const guards: Pick<ModalContentProps, 'onEscapeKeyDown' | 'onInteractOutside' | 'onOpenAutoFocus'> = {
    onEscapeKeyDown: (event) => {
      if (hasOpenFloatingLayer()) return event.preventDefault();
      // The first Escape leaves the field; the next one closes.
      if (noteTyped(content.current) && document.activeElement?.matches('textarea, input, [contenteditable="true"]') && content.current?.contains(document.activeElement)) {
        event.preventDefault();
        content.current.focus();
      }
    },
    onInteractOutside: (event) => {
      if (noteTyped(content.current) || !modalDismissesOnOutsideInteraction(event.detail.originalEvent.target, true)) event.preventDefault();
    },
    onOpenAutoFocus: (event) => {
      event.preventDefault();
      (content.current?.querySelector<HTMLElement>('[data-autofocus]') ?? content.current)?.focus();
    },
  };
  return { content, guards };
}
