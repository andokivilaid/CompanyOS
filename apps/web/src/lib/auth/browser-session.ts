/**
 * The browser's copy of the session: an access token in memory, never a cookie.
 *
 * The Supabase session cookie is HttpOnly (CASA ASVS 2.3.2): the refresh token
 * stays on the server. This module asks the same-origin, no-store
 * `GET /api/auth/session` for the part the page may hold (access token, its
 * expiry, the user) and keeps it in memory. Every browser consumer reads it
 * here: `getToken` for `createKortix` (`lib/auth-token.ts`), the auth provider,
 * the navigation session gate, and the in-memory Supabase client
 * (`lib/supabase/client.ts`) that MFA enrolment and profile updates use.
 *
 * Refreshes happen on the server, inside that route. GoTrue refresh tokens are
 * single use, and local Supabase runs `refresh_token_reuse_interval = 0`: two
 * refreshes of one token at once revoke the whole token family. So every call
 * is single-flight inside a tab and holds a Web Lock across tabs; the second
 * tab's request then carries the cookie the first one already rotated, and the
 * server has nothing to refresh.
 *
 * Replaces auth-js's own browser machinery: its refresh timer (see
 * {@link scheduleRefresh}), its cross-tab `BroadcastChannel`, and
 * `onAuthStateChange` ({@link onBrowserAuthChange}).
 */
import type { User } from '@supabase/supabase-js';

import { isInExtensionPanel, writePanelMarker } from '@/lib/supabase/panel-cookies';

export interface BrowserSession {
  access_token: string;
  token_type: string;
  expires_in: number;
  /** Unix seconds. */
  expires_at: number;
  user: User;
}

export type BrowserAuthEvent =
  | 'SIGNED_IN'
  | 'SIGNED_OUT'
  | 'TOKEN_REFRESHED'
  | 'USER_UPDATED'
  | 'MFA_CHALLENGE_VERIFIED';

export type BrowserAuthListener = (
  event: BrowserAuthEvent,
  session: BrowserSession | null,
) => void | Promise<void>;

export const SESSION_ENDPOINT = '/api/auth/session';

/**
 * The least life a token handed out may have left, in seconds: the
 * middleware's refresh margin (90 s, `SESSION_REFRESH_MARGIN_MS`) plus 30 s
 * for a client clock that runs behind the server's.
 */
export const SESSION_MIN_TTL_SECONDS = 120;

const LOCK_NAME = 'kortix:auth-session';
const CHANNEL_NAME = 'kortix:auth-session';
const FETCH_TIMEOUT_MS = 20_000;
/** A fresh answer is reused this long even when the client clock calls it stale. */
const ANSWER_REUSE_MS = 10_000;
const RETRY_DELAY_MS = 15_000;

/** Thrown when the session route did not answer (network, 5xx): the session is unknown, not gone. */
export class SessionUnavailableError extends Error {
  constructor(readonly status: number | null) {
    super(status ? `Session service answered ${status}` : 'Session service unreachable');
    this.name = 'SessionUnavailableError';
  }
}

// ── State ──
/** `undefined` until the first answer: unknown, not signed out. */
let current: BrowserSession | null | undefined;
let stale = false;
let answeredAt = 0;
let inflight: Promise<BrowserSession | null> | null = null;
let inflightForced = false;
/** Bumped by every authoritative write; a fetch started before one must not land after it. */
let generation = 0;
const listeners = new Set<BrowserAuthListener>();
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let channel: BroadcastChannel | null = null;
let installed = false;

type Fetcher = (force: boolean) => Promise<BrowserSession | null>;
let fetchSessionImpl: Fetcher = (force) => fetchSession(force);

function isBrowser(): boolean {
  return typeof window !== 'undefined';
}

function hasLife(session: BrowserSession, nowMs: number, seconds: number): boolean {
  return session.expires_at * 1000 - nowMs > seconds * 1000;
}

/** The session as last known, without a request. `undefined` = not asked yet. */
export function peekBrowserSession(): BrowserSession | null | undefined {
  return current;
}

/**
 * The current session, with at least {@link SESSION_MIN_TTL_SECONDS} of life,
 * or `null` when signed out. `force` asks the server for a refresh (after the
 * API rejected the token, or after a profile change that the token's claims
 * must carry). Rejects with {@link SessionUnavailableError} when the answer is
 * unknown.
 */
export function getBrowserSession(options: { force?: boolean } = {}): Promise<BrowserSession | null> {
  if (!isBrowser()) return Promise.resolve(null);
  install();
  const force = options.force === true;
  const now = Date.now();
  if (!force && !stale && current !== undefined) {
    if (current === null) return Promise.resolve(null);
    if (hasLife(current, now, SESSION_MIN_TTL_SECONDS)) return Promise.resolve(current);
    // The server just answered and still calls it fresh (its clock, its call).
    if (now - answeredAt < ANSWER_REUSE_MS && hasLife(current, now, 5)) return Promise.resolve(current);
  }
  if (inflight && (inflightForced || !force)) return inflight;

  const startedAt = generation;
  const run = fetchSessionImpl(force)
    .then((next) => {
      if (generation !== startedAt) return current ?? null;
      commit(next);
      return next;
    })
    .finally(() => {
      if (inflight === run) {
        inflight = null;
        inflightForced = false;
      }
    });
  inflight = run;
  inflightForced = force;
  return run;
}

/**
 * Take a session a same-origin auth route just answered (sign-in, MFA verify):
 * the route already wrote the cookie, so no request is needed.
 */
export function adoptBrowserSession(
  session: BrowserSession,
  event: 'SIGNED_IN' | 'MFA_CHALLENGE_VERIFIED' = 'SIGNED_IN',
): void {
  if (!isBrowser()) return;
  install();
  // The same answer adopted twice (the route helper and the page both hand it over).
  if (current?.access_token === session.access_token && event === 'SIGNED_IN') return;
  generation++;
  const previousUserId = current?.user.id ?? null;
  commit(session, previousUserId === session.user.id && event === 'SIGNED_IN' ? 'TOKEN_REFRESHED' : event);
  if (previousUserId !== session.user.id) broadcast();
}

/** This tab signed out: forget the session and tell the other tabs. */
export function clearBrowserSession(): void {
  if (!isBrowser()) return;
  install();
  generation++;
  const hadSession = current !== null;
  commit(null, hadSession ? 'SIGNED_OUT' : undefined);
  broadcast();
}

/** The next read asks the server again (another tab changed the session, or a call proved it dead). */
export function invalidateBrowserSession(): void {
  stale = true;
}

/**
 * The in-memory Supabase client wrote a session back (`updateUser` → a new
 * user object). Only the user is taken: the client never mints tokens.
 */
export function noteClientSessionWrite(raw: string): void {
  let parsed: { access_token?: unknown; user?: unknown } | null = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!current || !parsed || typeof parsed.user !== 'object' || parsed.user === null) return;
  if (parsed.access_token !== current.access_token) {
    // Every session-minting call runs server-side; a new token here means one
    // was missed, and the server's cookie is still the truth.
    console.error('[auth] the browser Supabase client minted a session; ignoring it');
    invalidateBrowserSession();
    return;
  }
  commit({ ...current, user: parsed.user as User }, 'USER_UPDATED');
}

export function onBrowserAuthChange(listener: BrowserAuthListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function commit(next: BrowserSession | null, hint?: BrowserAuthEvent): void {
  const previous = current;
  current = next;
  stale = false;
  answeredAt = Date.now();
  scheduleRefresh(previous && next && previous.access_token === next.access_token);
  const event = hint ?? (previous === undefined ? null : changeEvent(previous, next));
  if (event) emit(event, next);
}

function changeEvent(previous: BrowserSession | null, next: BrowserSession | null): BrowserAuthEvent | null {
  if (!previous && !next) return null;
  if (!next) return 'SIGNED_OUT';
  if (!previous || previous.user.id !== next.user.id) return 'SIGNED_IN';
  if (previous.access_token !== next.access_token) return 'TOKEN_REFRESHED';
  return null;
}

function emit(event: BrowserAuthEvent, session: BrowserSession | null): void {
  for (const listener of [...listeners]) {
    try {
      const result = listener(event, session);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((error) => console.error('[auth] listener failed:', error));
      }
    } catch (error) {
      console.error('[auth] listener failed:', error);
    }
  }
}

async function fetchSession(force: boolean): Promise<BrowserSession | null> {
  // The side panel's session lives in a partitioned cookie; the marker tells
  // the server to answer with partitioned attributes.
  if (isInExtensionPanel()) writePanelMarker();
  const params = new URLSearchParams({ min_ttl: String(SESSION_MIN_TTL_SECONDS) });
  if (force) params.set('refresh', '1');
  const request = async (): Promise<BrowserSession | null> => {
    let response: Response;
    try {
      response = await fetch(`${SESSION_ENDPOINT}?${params}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        // A navigation must not abort a refresh mid-flight: the rotated cookie
        // would be lost with it.
        keepalive: true,
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new SessionUnavailableError(null);
    }
    if (!response.ok) throw new SessionUnavailableError(response.status);
    const body = (await response.json()) as { session?: BrowserSession | null };
    return body.session ?? null;
  };
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks?.request ? locks.request(LOCK_NAME, request) : request();
}

/**
 * Refresh before the token enters the middleware's margin, so a reload or a
 * click never meets a stale cookie. Only a visible tab refreshes (auth-js did
 * the same); a hidden one catches up on `visibilitychange`.
 */
function scheduleRefresh(sameToken: boolean | null | undefined = false): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  if (!current || !isBrowser()) return;
  const dueMs = current.expires_at * 1000 - SESSION_MIN_TTL_SECONDS * 1000 - Date.now();
  // An unchanged token that is already due means the server's clock disagrees:
  // check again shortly instead of in a tight loop.
  const delay = Math.max(dueMs, sameToken ? RETRY_DELAY_MS : 1_000);
  refreshTimer = setTimeout(refreshWhenDue, Math.min(delay, 2 ** 31 - 1));
}

function refreshWhenDue(): void {
  refreshTimer = null;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  getBrowserSession().catch(() => {
    if (!refreshTimer) refreshTimer = setTimeout(refreshWhenDue, RETRY_DELAY_MS);
  });
}

function broadcast(): void {
  try {
    channel?.postMessage({ type: 'session-changed' });
  } catch {
    // A closed channel: the other tabs catch up on their next read.
  }
}

function install(): void {
  if (installed || !isBrowser()) return;
  installed = true;
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = () => {
      invalidateBrowserSession();
      getBrowserSession().catch(() => {});
    };
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !current) return;
      if (!hasLife(current, Date.now(), SESSION_MIN_TTL_SECONDS)) getBrowserSession().catch(() => {});
      else scheduleRefresh();
    });
  }
}

/** Test-only: replace the network fetch. */
export function __setSessionFetchForTests(impl?: Fetcher): void {
  fetchSessionImpl = impl ?? ((force) => fetchSession(force));
}

/** Test-only: forget everything. */
export function __resetBrowserSessionForTests(): void {
  current = undefined;
  stale = false;
  answeredAt = 0;
  inflight = null;
  inflightForced = false;
  generation = 0;
  listeners.clear();
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  fetchSessionImpl = (force) => fetchSession(force);
}
