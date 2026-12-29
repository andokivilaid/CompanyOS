'use client';

import { useArtifact } from '@kortix/sdk/react';
import { useEffect, useSyncExternalStore } from 'react';

/** When this browser last showed each artifact (its `updated_at` then), so a later change can show. */
const KEY = 'kortix:artifacts-seen:v1';
/** The most artifacts it remembers; the oldest entry goes first. */
const MAX = 200;
let seen: Record<string, string> | null = null; // replica-local: this browser's own localStorage, read once.
const listeners = new Set<() => void>(); // replica-local: the mounted rows of this page.

function readSeen(): Record<string, string> {
  if (seen) return seen;
  seen = {};
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? 'null') as unknown;
    if (raw && typeof raw === 'object') seen = Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    // Unreadable storage: nothing reads as changed.
  }
  return seen;
}

function markSeen(id: string, updatedAt: string) {
  const now = readSeen();
  if (now[id] === updatedAt) return;
  const { [id]: _old, ...rest } = now;
  seen = Object.fromEntries([...Object.entries(rest), [id, updatedAt] as const].slice(-MAX));
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(seen));
  } catch {
    // Storage full or blocked: the dot is right until reload.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * Whether a kept artifact changed since this person last had it on screen:
 * its pin and its tab then carry a blue dot. The first sight of an artifact is
 * no change. `shown`: it is on screen now.
 */
export function useArtifactChanged(projectId: string, id: string | null, shown: boolean): boolean {
  const updatedAt = useArtifact(projectId, id).data?.updated_at ?? null;
  const last = useSyncExternalStore(
    subscribe,
    () => (id ? readSeen()[id] : undefined),
    () => undefined,
  );
  useEffect(() => {
    if (id && updatedAt && (shown || last === undefined)) markSeen(id, updatedAt);
  }, [id, updatedAt, shown, last]);
  return !shown && !!updatedAt && last !== undefined && Date.parse(updatedAt) > Date.parse(last);
}
