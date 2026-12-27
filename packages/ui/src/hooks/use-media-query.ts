'use client';

import { useSyncExternalStore } from 'react';

interface MediaQueryStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => boolean;
}

const stores = new Map<string, MediaQueryStore>();
const getServerSnapshot = () => false;

function getMediaQueryStore(query: string): MediaQueryStore {
  const existing = stores.get(query);
  if (existing) return existing;

  const listeners = new Set<() => void>();
  let mql: MediaQueryList | null = null;
  let onChange: (() => void) | null = null;
  let boundWindow: Window | null = null;

  const unbind = () => {
    if (mql && onChange) {
      mql.removeEventListener('change', onChange);
    }
    mql = null;
    onChange = null;
    boundWindow = null;
  };

  const store: MediaQueryStore = {
    subscribe(listener) {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return () => {};
      }
      if (boundWindow !== window) {
        unbind();
      }
      if (!mql) {
        mql = window.matchMedia(query);
        boundWindow = window;
        onChange = () => {
          for (const cb of listeners) cb();
        };
        mql.addEventListener('change', onChange);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unbind();
        }
      };
    },
    getSnapshot() {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return false;
      }
      if (mql && boundWindow === window) {
        return mql.matches;
      }
      return window.matchMedia(query).matches;
    },
  };

  stores.set(query, store);
  return store;
}

export function useMediaQuery(query: string): boolean {
  const store = getMediaQueryStore(query);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, getServerSnapshot);
}
