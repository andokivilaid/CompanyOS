'use client';

import { useEffect } from 'react';

export interface SuggestionListboxAria {
  /** DOM id of the active suggestion listbox (`composer-suggestions-mention` or `composer-suggestions-slash`). */
  id: string;
  /** DOM id of the currently highlighted option (`mention-row-0`, `slash-row-2`, ...). */
  activeId: string | null;
}

type Listener = (state: SuggestionListboxAria | null) => void;

let currentListbox: SuggestionListboxAria | null = null;
const listeners = new Set<Listener>();

function emit(next: SuggestionListboxAria | null) {
  if (
    currentListbox === next ||
    (currentListbox && next && currentListbox.id === next.id && currentListbox.activeId === next.activeId)
  ) {
    return;
  }
  currentListbox = next;
  for (const listener of listeners) {
    listener(next);
  }
}

/** Subscribe to active suggestion listbox ARIA state without any DOM MutationObserver. */
export function subscribeSuggestionListbox(listener: Listener): () => void {
  listeners.add(listener);
  listener(currentListbox);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Publishes an open suggestion menu's listbox id and active option id directly
 * to the focused composer editor, replacing the global `document.body`
 * `MutationObserver` + `querySelectorAll('[role="listbox"]')` scan.
 */
export function usePublishSuggestionListbox(id: string | null, activeId: string | null): void {
  useEffect(() => {
    if (!id) {
      if (currentListbox) emit(null);
      return;
    }
    emit({ id, activeId });
    return () => {
      if (currentListbox?.id === id) emit(null);
    };
  }, [id, activeId]);
}
