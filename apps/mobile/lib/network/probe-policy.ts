/**
 * Reachability probe cadence. One probe a minute while online keeps the radio
 * mostly idle; a failure re-checks after 10 s so recovery shows quickly. One
 * failed probe on a flaky network does not show the offline banner.
 */
export const ONLINE_PROBE_INTERVAL_MS = 60_000;
export const OFFLINE_PROBE_INTERVAL_MS = 10_000;
const FAILURES_BEFORE_OFFLINE = 2;

/** Failure count after a probe: success resets it, failure increments it. */
export function nextFailureCount(consecutiveFailures: number, ok: boolean): number {
  return ok ? 0 : consecutiveFailures + 1;
}

/** Delay before the next probe. `consecutiveFailures` includes this probe. */
export function nextProbeDelay(ok: boolean, consecutiveFailures: number): number {
  return ok && consecutiveFailures === 0 ? ONLINE_PROBE_INTERVAL_MS : OFFLINE_PROBE_INTERVAL_MS;
}

export function shouldShowOffline(consecutiveFailures: number): boolean {
  return consecutiveFailures >= FAILURES_BEFORE_OFFLINE;
}

/**
 * A recheck asked for by a failed request runs at most once in this window,
 * so a burst of failing requests sends one probe, not one each.
 */
export const RECHECK_MIN_GAP_MS = 3_000;

/** Whether a recheck may probe now: no probe running and none started within `RECHECK_MIN_GAP_MS`. */
export function canRecheck(nowMs: number, lastProbeStartMs: number | null, running: boolean): boolean {
  if (running) return false;
  return lastProbeStartMs === null || nowMs - lastProbeStartMs >= RECHECK_MIN_GAP_MS;
}

/**
 * A request error that means the server was not reached: no HTTP status
 * (a thrown fetch, a timeout). A response with any status, a cancelled
 * request, and a database error with its own code all reached the server.
 */
export function isNetworkFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { status, name, code } = error as { status?: unknown; name?: unknown; code?: unknown };
  if (typeof status === 'number') return false;
  if (name === 'AbortError') return false;
  return code === undefined || code === 'TIMEOUT';
}
