'use client';

import { useEffect, useSyncExternalStore } from 'react';

import { resolveUrlToggle, urlToggleKey } from '../lib/url-toggle';
import { useUiSearchParams } from '../providers/ui-provider';

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}
const noSubscribe = () => () => {};

function readStored(name: string): string | null {
  try {
    return window.localStorage.getItem(urlToggleKey(name));
  } catch {
    return null;
  }
}

function writeStored(name: string, value: '1' | null) {
  try {
    if (value) window.localStorage.setItem(urlToggleKey(name), value);
    else window.localStorage.removeItem(urlToggleKey(name));
  } catch {
    // Storage off (private mode): the toggle lasts while the param is in the URL.
  }
  listeners.forEach((listener) => listener());
}

/**
 * A sticky URL toggle (`lib/url-toggle.ts`): `?<name>=1` on and remembered,
 * `?<name>=0` off and forgotten, else the remembered value. Off on the server
 * and on the first client render, so hydration matches. The param comes from
 * the host router (`useUiSearchParams`), so a client navigation that changes
 * the query re-renders the toggle.
 */
export function useUrlToggle(name: string): boolean {
  const param = useUiSearchParams()?.get(name) ?? null;
  const stored = useSyncExternalStore(subscribe, () => readStored(name), () => null);
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  const state = resolveUrlToggle(param, stored);
  useEffect(() => {
    if (hydrated && state.write !== undefined) writeStored(name, state.write);
  }, [hydrated, name, state.write]);
  return hydrated && state.on;
}
