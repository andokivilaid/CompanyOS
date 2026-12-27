'use client';

import { PROD_TARGET, setupTarget, type SetupTarget } from '@kortix/shared/setup-guide';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

const COPIED_MS = 2000;

const noSubscription = () => () => {};

/**
 * The deployment this page is served from: a prompt copied on dev.kortix.com or
 * localhost points at that deployment's own guide, so it is testable there.
 * The server render uses production; the browser corrects it after hydration.
 * Loopmaxxing and the homepage's agent setup dialog both read it.
 */
export function useSetupTarget(): SetupTarget {
  const origin = useSyncExternalStore(noSubscription, () => window.location.origin, () => PROD_TARGET.origin);
  return useMemo(() => setupTarget(origin), [origin]);
}

/** Copies `text`; `copied` is true for two seconds after a write that succeeded. */
export function useCopy(text: string) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  /** True once the text is on the clipboard. */
  const copy = async (): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return false; // Nothing reached the clipboard: claim nothing.
    }
    flash();
    return true;
  };
  /** Shows the copied state without writing to the clipboard: another button already did. */
  const flash = () => {
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return { copied, copy, flash };
}
