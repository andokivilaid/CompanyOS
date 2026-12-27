'use client';

import type { NeedsYouItem } from '@kortix/sdk';
import { useNeedsYou } from '@kortix/sdk/react';
import { useSyncExternalStore } from 'react';

const KEY = 'kortix:review-auto-advance';
const listeners = new Set<() => void>();
const readAuto = () => {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
};

/** Whether the next item opens after an answer. On until the person turns it off, on this device. */
export function useAutoAdvance(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readAuto,
    () => true,
  );
  return [
    on,
    (next) => {
      try {
        localStorage.setItem(KEY, next ? 'on' : 'off');
      } catch {
        // Private windows refuse storage; the setting then lasts as long as it can: not at all.
      }
      for (const listener of listeners) listener();
    },
  ];
}

/** The id the review dialog opens, or null for an ask that has its own surface. */
function openableId(item: NeedsYouItem): string | null {
  if (item.id.startsWith('review:')) return item.id.slice('review:'.length);
  return item.id.startsWith('call:') ? item.id : null;
}

/** What waits on the person from the same agent as `itemId`, oldest place kept: the ids the dialog steps through. */
export function reviewQueue(items: readonly NeedsYouItem[], itemId: string, agent: string | null): string[] {
  const current = items.find((item) => openableId(item) === itemId);
  const owner = current ? (current.bot_id ?? current.agent_name) : agent;
  return items.flatMap((item) => {
    const id = openableId(item);
    return id && (item.bot_id ?? item.agent_name) === owner ? [id] : [];
  });
}

/** The item to open once `itemId` is answered: the one after it, else the first left. */
export function afterAnswer(ids: readonly string[], itemId: string): string | null {
  const rest = ids.filter((id) => id !== itemId);
  return rest[Math.max(0, ids.indexOf(itemId))] ?? rest[0] ?? null;
}

/**
 * Before the item loads: does it open beside its chat? The waiting list says what kind it is.
 * One that no longer waits is taken for an output, the kind people come back to.
 */
export function opensBesideChat(items: readonly NeedsYouItem[] | undefined, itemId: string): boolean {
  if (itemId.startsWith('call:')) return false;
  const known = items?.find((item) => openableId(item) === itemId);
  return !known || (known.review_kind === 'output' && !!known.session_id);
}

export function useReviewQueue(projectId: string, itemId: string | null, agent: string | null) {
  const { data } = useNeedsYou(projectId, { enabled: !!itemId });
  return {
    queue: itemId && data?.items ? reviewQueue(data.items, itemId, agent) : [],
    besideChat: !!itemId && opensBesideChat(data?.items, itemId),
  };
}
