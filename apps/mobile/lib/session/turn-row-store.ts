/**
 * Values the transcript's rows read that change while the rest of the list
 * does not: the agent-run layout (each stream delta of a run remakes it) and
 * the session status (busy, retry, idle).
 *
 * A FlatList re-renders EVERY mounted cell when its `renderItem` changes
 * identity, so `renderItem` must not depend on these. The page writes them
 * here; each row subscribes with a selector and re-renders only when its own
 * selection changes (`useSyncExternalStore` compares with `Object.is`). The
 * selection must be stable while the snapshot is: a stored object, a
 * boolean, or `undefined`.
 */
import { useSyncExternalStore } from 'react';

export interface RowStore<T> {
  get(): T;
  /** Replaces the snapshot and notifies subscribers. The same object is a no-op. */
  set(next: T): void;
  subscribe(listener: () => void): () => void;
}

export function createRowStore<T>(initial: T): RowStore<T> {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    set(next) {
      if (Object.is(next, snapshot)) return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** One row's slice of the store. */
export function useRowStore<T, S>(store: RowStore<T>, select: (snapshot: T) => S): S {
  const getSnapshot = () => select(store.get());
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
