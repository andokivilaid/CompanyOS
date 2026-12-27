/**
 * Shared auth token helpers.
 *
 * Provides Supabase JWT authentication for all requests.
 *
 * `getSupabaseAccessToken()` is the unified getter: returns the Supabase JWT.
 * Use it anywhere you need to authenticate against the sandbox proxy. The
 * token comes from the in-memory browser session (`lib/auth/browser-session.ts`);
 * the session cookie itself is HttpOnly and never read here.
 *
 * **Deduplication**: Multiple callers (SSE, health check, session fetch, etc.)
 * all call getSupabaseAccessToken() on page load simultaneously. The inflight
 * promise ensures only ONE session read runs at a time; all others piggyback.
 *
 * **Caching**: The resolved token is cached for TOKEN_CACHE_TTL (30s). Within
 * that window, subsequent calls return instantly. After TTL, the next call
 * refreshes from Supabase.
 */

import { getBrowserSession } from '@/lib/auth/browser-session';
import { sleep } from '@kortix/shared/guards';

/** Max retries for token acquisition when the session route does not answer */
const TOKEN_MAX_RETRIES = 2;
/** Base delay between retries (ms) — doubles each attempt */
const TOKEN_RETRY_BASE_DELAY = 300;
/** How long to cache a resolved token (ms) */
const TOKEN_CACHE_TTL = 30_000;
/** Extra retries while auth cookies/session hydrate on first load */
const TOKEN_HYDRATION_RETRIES = 3;
const TOKEN_HYDRATION_BASE_DELAY = 250;

// ── Token cache ──
let cachedToken: string | null = null;
let cachedAt = 0;
let bootstrapToken: string | null = null;

/**
 * Monotonic generation counter for the token cache. Bumped by every
 * AUTHORITATIVE write to the cache — `setCachedAuthToken` and
 * `setBootstrapAuthToken`, which run at every identity boundary (sign-in,
 * sign-out, token refresh, 401 recovery).
 *
 * `getSupabaseAccessToken()` captures the epoch before starting a fetch and
 * checks it again after that fetch resolves. If the epoch moved in between,
 * an authoritative write already happened while this fetch was in flight, so
 * its result is discarded rather than committed: a fetch started against one
 * identity must never land its answer on top of whatever replaced it.
 */
let authEpoch = 0;
/** A clear fences requests from the previous identity, even after another sign-in. */
let lastClearEpoch = 0;

// ── Inflight deduplication ──
let inflight: Promise<string | null> | null = null;
/** The epoch that was current when `inflight` was started. Captured once, by
 *  whichever caller starts the fetch, and read by every caller that dedupes
 *  onto it (see `getSupabaseAccessToken`) — a piggybacker must run the same
 *  epoch check as the caller that started the fetch, not skip it. */
let inflightEpoch = 0;
/** `Date.now()` when `inflight` started; read by {@link pendingTokenReadMs}. */
let inflightStartedAt = 0;

/**
 * Test-only seam for the real session read (`fetchToken`, defined below).
 * Production code always leaves this pointed at the real implementation —
 * only `__setFetchTokenForTests` ever reassigns it, so a test can resolve or
 * reject a fetch on its own schedule to exercise the race above without
 * mocking `@/lib/supabase/client` (a process-wide `mock.module` in this repo
 * — see `sign-out-sequence.test.ts`'s doc comment for why DI is preferred).
 */
let fetchTokenImpl: (force: boolean) => Promise<string | null> = (force) => fetchToken(force);

/** Set by a 401: the next real fetch asks the server to refresh the session. */
let forceRefreshNext = false;

/**
 * Get the current Supabase access token with caching + deduplication.
 *
 * Fast path: returns cached token if within TTL.
 * Slow path: deduplicates concurrent calls into a single auth roundtrip.
 */
export async function getSupabaseAccessToken(): Promise<string | null> {
  // Installer/bootstrap flow: server actions may set auth cookies without a
  // client-side Supabase session yet. Use an injected token until the client
  // session hydrates.
  if (bootstrapToken) {
    return bootstrapToken;
  }

  // Fast path: return cached token if still fresh
  if (cachedToken && Date.now() - cachedAt < TOKEN_CACHE_TTL) {
    return cachedToken;
  }

  // Deduplicate: if another call is already fetching, piggyback on the
  // SAME promise. CRITICAL: piggybacking is the NORMAL case here, not an
  // edge case (see the dedup note in the module doc comment — "5+
  // parallel Supabase auth roundtrips" collapsed to one). The old code
  // returned the raw in-flight promise directly to a piggybacker
  // (`if (inflight) return inflight;`), which bypassed the epoch check
  // below entirely for every caller except whichever one happened to
  // start the fetch: a piggybacker awaiting that raw promise got the
  // stale token STRING even when an invalidation landed while it waited.
  // Every caller — starter and piggybacker alike — now runs the same
  // epoch check against the SAME captured `inflightEpoch`.
  if (!inflight) {
    // Captured BEFORE the fetch starts: if an authoritative write
    // (setCachedAuthToken / setBootstrapAuthToken) lands while this
    // fetch is still in flight, the epoch below will have moved by the
    // time it resolves, and this call's result is stale relative to
    // whatever that write established.
    inflightEpoch = authEpoch;
    inflightStartedAt = Date.now();
    const force = forceRefreshNext;
    forceRefreshNext = false;
    inflight = fetchTokenImpl(force);
  }
  const epochAtStart = inflightEpoch;
  const pending = inflight;

  try {
    const token = await pending;
    if (authEpoch !== epochAtStart) {
      // Discard this fetch's result. Hydration can publish a valid token
      // while callers wait; use that publication unless a clear intervened.
      // A request from before sign-out must never inherit the next identity.
      if (lastClearEpoch > epochAtStart) return null;
      if (bootstrapToken) return bootstrapToken;
      return cachedToken && Date.now() - cachedAt < TOKEN_CACHE_TTL ? cachedToken : null;
    }
    cachedToken = token;
    cachedAt = Date.now();
    return token;
  } finally {
    // Guarded, not unconditional: if a LATER caller already started a
    // NEW fetch (its own `if (!inflight)` branch, after an
    // invalidation) while this one was still resolving, clearing
    // `inflight` unconditionally here would clobber that newer
    // in-flight promise and make the next caller after THIS one start
    // a redundant third fetch instead of joining the newer one.
    if (inflight === pending) inflight = null;
  }
}

/**
 * How long the token read every API request is waiting on has been pending, in
 * ms; 0 when none is. `screen_stalled` reports it: a long wait means its
 * requests never left the browser.
 */
export function pendingTokenReadMs(now = Date.now()): number {
  return inflight ? now - inflightStartedAt : 0;
}

/**
 * Retry token acquisition for initial auth hydration / stale cache recovery.
 */
export async function getSupabaseAccessTokenWithRetry(options?: {
  attempts?: number;
  baseDelayMs?: number;
  invalidateBetweenAttempts?: boolean;
}): Promise<string | null> {
  const {
    attempts = TOKEN_HYDRATION_RETRIES,
    baseDelayMs = TOKEN_HYDRATION_BASE_DELAY,
    invalidateBetweenAttempts = true,
  } = options ?? {};

  let token = await getSupabaseAccessToken();
  for (let attempt = 0; !token && attempt < attempts; attempt++) {
    await sleep(baseDelayMs * 2 ** attempt);
    if (invalidateBetweenAttempts) {
      invalidateTokenCache();
    }
    token = await getSupabaseAccessToken();
  }

  return token;
}

/**
 * Invalidate the cached token (e.g. after a 401 response).
 * The next getSupabaseAccessToken() call will fetch fresh.
 */
export function invalidateTokenCache(): void {
  setCachedAuthToken(null);
}

/**
 * Sync the resolved auth token cache without affecting bootstrap mode.
 *
 * Bumps `authEpoch` unconditionally — this is an authoritative write, so any
 * fetch already in flight was started against the PREVIOUS identity state.
 * On a clear (`token === null`) that fetch's eventual result must not even be
 * handed to whoever is piggybacking on it, so `inflight` is dropped too: the
 * next caller starts its own fetch under the new epoch instead of inheriting
 * a promise that predates this invalidation.
 */
export function setCachedAuthToken(token: string | null): void {
  authEpoch++;
  cachedToken = token;
  cachedAt = token ? Date.now() : 0;
  if (!token) {
    lastClearEpoch = authEpoch;
    inflight = null;
  }
}

/**
 * Seed auth for setup/install flows that receive a JWT from server actions
 * before the browser Supabase client has established local session state.
 */
export function setBootstrapAuthToken(token: string | null): void {
  authEpoch++;
  bootstrapToken = token;
  if (token) {
    setCachedAuthToken(token);
  }
}

/**
 * The SDK's 401 hook (`getToken.invalidate`). Drops the rejected token and
 * makes the next read a forced server-side refresh. Single flight: once the cache
 * holds a different token (or a refresh is already in flight and the cache is
 * empty) a late 401 on the old token changes nothing.
 */
function invalidateRejectedToken(rejectedToken: string): void {
  if (bootstrapToken === rejectedToken) bootstrapToken = null;
  else if (cachedToken !== rejectedToken) return;
  forceRefreshNext = true;
  setCachedAuthToken(null);
}

/** `getToken` for `configureKortix`: the cached getter plus the 401 hook. */
export const kortixGetToken = Object.assign(() => getSupabaseAccessToken(), {
  invalidate: invalidateRejectedToken,
});

/**
 * Test-only: point `fetchTokenImpl` at a caller-supplied stand-in, or restore
 * the real `fetchToken` when called with no argument / `undefined`. See the
 * doc comment on `fetchTokenImpl` for why this exists instead of a
 * `mock.module('@/lib/supabase/client', ...)`.
 */
export function __setFetchTokenForTests(impl?: (force: boolean) => Promise<string | null>): void {
  fetchTokenImpl = impl ?? ((force) => fetchToken(force));
}

/**
 * Test-only: reset every module-level cache field to its startup value.
 * Module state here is never cleared in production — the tab just reloads —
 * so each test that exercises the cache needs a clean slate.
 */
export function __resetAuthTokenCacheForTests(): void {
  cachedToken = null;
  cachedAt = 0;
  bootstrapToken = null;
  authEpoch = 0;
  lastClearEpoch = 0;
  inflight = null;
  inflightEpoch = 0;
  forceRefreshNext = false;
  fetchTokenImpl = (force) => fetchToken(force);
}

/**
 * Internal: read the access token from the in-memory browser session
 * (`lib/auth/browser-session.ts`), which asks `GET /api/auth/session` when it
 * holds nothing fresh. The session cookie is HttpOnly: the server refreshes,
 * the browser never sees the refresh token.
 *
 * `force` (the API rejected the token though its `exp` is in the future, so it
 * was rotated or revoked server-side) asks the server for a refresh.
 */
async function fetchToken(force = false): Promise<string | null> {
  for (let attempt = 0; attempt <= TOKEN_MAX_RETRIES; attempt++) {
    try {
      const session = await getBrowserSession({ force: force && attempt === 0 });
      return session?.access_token ?? null;
    } catch {
      // The session route did not answer: the session is unknown, not gone.
    }
    if (attempt < TOKEN_MAX_RETRIES) {
      await sleep(TOKEN_RETRY_BASE_DELAY * 2 ** attempt);
    }
  }
  return null;
}
