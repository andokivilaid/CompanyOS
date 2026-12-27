'use client';

import type { GatewayProjectRoutingPolicy } from '@kortix/sdk';
import { useEffect, useRef, useState } from 'react';

/**
 * A policy that saves itself. An edit shows at once and is stored in the
 * background, one request at a time: edits made while one is on its way are
 * sent together after it. A failed save drops the unsaved edits, so the screen
 * never shows a route the gateway does not run.
 */
export function useSavedPolicy({
  stored,
  signature,
  save,
  onSaved,
  onError,
}: {
  /** The policy on the server. Undefined while it loads. */
  stored: GatewayProjectRoutingPolicy | undefined;
  signature: (policy: GatewayProjectRoutingPolicy) => string;
  /** Resolves once `stored` holds the saved policy. */
  save: (policy: GatewayProjectRoutingPolicy) => Promise<unknown>;
  /** `undo` puts back the policy from before the edits this save stored. */
  onSaved: (undo: () => void) => void;
  onError: (error: unknown) => void;
}) {
  const [draft, setDraft] = useState<GatewayProjectRoutingPolicy | null>(null);
  const [hydrated, setHydrated] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // The server's policy replaces the draft only between saves.
  const storedSignature = stored ? signature(stored) : null;
  if (stored && !saving && storedSignature !== hydrated) {
    setHydrated(storedSignature);
    setDraft(stored);
  }

  const queued = useRef<GatewayProjectRoutingPolicy | null>(null);
  const before = useRef<GatewayProjectRoutingPolicy | null>(null);
  const running = useRef(false);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef({ save, onSaved, onError });
  useEffect(() => {
    latest.current = { save, onSaved, onError };
  });

  const flush = async () => {
    clearTimeout(timer.current);
    if (running.current || !queued.current) return;
    running.current = true;
    const previous = before.current;
    before.current = null;
    try {
      while (queued.current) {
        const next: GatewayProjectRoutingPolicy = queued.current;
        queued.current = null;
        await latest.current.save(next);
      }
      before.current = null;
      if (mounted.current && previous) latest.current.onSaved(() => edit(previous, { quiet: true }));
    } catch (error) {
      queued.current = null;
      before.current = null;
      clearTimeout(timer.current);
      setHydrated(null);
      latest.current.onError(error);
    } finally {
      running.current = false;
      setSaving(false);
    }
  };

  /** `wait` holds the save until the edits pause, for a slider. `quiet` offers no Undo. */
  const edit = (
    next: GatewayProjectRoutingPolicy,
    { wait = 0, quiet = false }: { wait?: number; quiet?: boolean } = {},
  ) => {
    if (!quiet) before.current ??= draft;
    setDraft(next);
    setSaving(true);
    queued.current = next;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), wait);
  };

  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void flushRef.current();
    };
  }, []);

  return { draft, saving, edit };
}
