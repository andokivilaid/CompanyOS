/**
 * Lightweight connectivity detection without a native module.
 *
 * NetInfo / expo-network aren't installed (they'd require a native rebuild), so
 * we infer reachability by probing the API origin with a short-timeout fetch.
 * Any HTTP response — even 401/404/5xx — means the server was reached, so we're
 * online; only a thrown/aborted request counts as offline. We re-probe on app
 * foreground and on the cadence in `probe-policy` (60 s online, 10 s after a
 * failure). The state flips to offline only after two consecutive failures.
 * A request that fails with no HTTP status probes at once
 * (`recheckOnlineStatus`), so a lost connection shows in seconds, not
 * minutes. The loop pauses while the app is in the background.
 *
 * The state is module-level so React Query's `onlineManager` can subscribe to
 * the same signal the banner shows (`subscribeOnlineStatus`).
 */

import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { API_URL } from '@/api/config';
import { canRecheck, nextFailureCount, nextProbeDelay, shouldShowOffline } from './probe-policy';

// Probe the API origin (strip the trailing /v1 path). Reaching ANY status =
// online; a network error or timeout = offline.
const PROBE_URL = API_URL.replace(/\/v1\/?$/, '') || API_URL;

/** One request to the API origin. True when it answered at all. */
export async function probe(timeoutMs = 4000): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(PROBE_URL, { method: 'HEAD', signal: controller.signal, cache: 'no-store' });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Optimistic (starts `true`) so the UI never flashes an offline banner during
// the first probe.
let online = true;
const listeners = new Set<(isOnline: boolean) => void>();

function publish(next: boolean) {
  if (next === online) return;
  online = next;
  listeners.forEach((listener) => listener(next));
}

/** Subscribe to reachability changes. Returns the unsubscribe function. */
export function subscribeOnlineStatus(listener: (isOnline: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getOnline(): boolean {
  return online;
}

/** The running loop's "probe now", when the loop runs. */
let recheckNow: (() => void) | null = null;

/**
 * Probe now, after a request failed with no HTTP status (`isNetworkFailure`).
 * A burst of failures sends one probe (`canRecheck`). Does nothing while no
 * component shows the online status or the app is in the background.
 */
export function recheckOnlineStatus(): void {
  recheckNow?.();
}

/**
 * Starts the probe loop. Returns the stop function. Runs at module scope, so
 * it does not depend on which component mounts the hook.
 */
function startProbeLoop(): () => void {
  let active = true;
  let paused = AppState.currentState === 'background';
  let running = false;
  let failures = 0;
  let lastProbeStart: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const schedule = (ms: number) => {
    clear();
    timer = setTimeout(check, ms);
  };

  async function check() {
    if (running || !active || paused) return;
    running = true;
    lastProbeStart = Date.now();
    const ok = await probe();
    running = false;
    if (!active) return;
    failures = nextFailureCount(failures, ok);
    publish(!shouldShowOffline(failures));
    // Backgrounded during the probe: the next probe waits for the foreground.
    if (!paused) schedule(nextProbeDelay(ok, failures));
  }

  recheckNow = () => {
    if (!active || paused || !canRecheck(Date.now(), lastProbeStart, running)) return;
    void check();
  };

  if (!paused) void check();
  const sub = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      paused = false;
      void check();
    } else if (state === 'background') {
      // No probes in the background: the radio stays idle.
      paused = true;
      clear();
    }
  });

  return () => {
    active = false;
    recheckNow = null;
    clear();
    sub.remove();
  };
}

let hookCount = 0;
let stopProbeLoop: (() => void) | null = null;

/** Returns whether the device can currently reach the backend. The probe loop
 *  runs while at least one component uses this hook. */
export function useOnlineStatus(): boolean {
  useEffect(() => {
    hookCount += 1;
    if (hookCount === 1) stopProbeLoop = startProbeLoop();
    return () => {
      hookCount -= 1;
      if (hookCount > 0) return;
      stopProbeLoop?.();
      stopProbeLoop = null;
      // With no probe running nothing could report recovery, so assume online
      // rather than leave React Query paused.
      publish(true);
    };
  }, []);

  return useSyncExternalStore(subscribeOnlineStatus, getOnline);
}
