
import {
  isAuthRetryableFetchError,
  isAuthSessionMissingError,
  type Session,
  type User,
} from '@supabase/supabase-js';
import { cookies, headers } from 'next/headers';

import { isDefinitiveSessionRejection } from '@/lib/auth/session-rejection';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';
import { isDeadSessionAuthError } from '@/lib/supabase/middleware-identity';
import { hasPanelMarker } from '@/lib/supabase/panel-cookies';
import { createClient } from '@/lib/supabase/server';
import { readUnverifiedSession } from '@/lib/supabase/session-cookie';
import {
  isSessionCookieName,
  requestIsHttps,
  SESSION_COOKIE_MAX_AGE_SECONDS,
  sessionCookieOptions,
  sessionPresenceWrite,
  type SessionCookieOptions,
} from '@/lib/supabase/session-cookie-options';

/**
 * The server half of the HttpOnly session (CASA ASVS 2.3.2).
 *
 * The Supabase session cookie holds the refresh token. Only the server reads
 * and writes it. The browser asks `GET /api/auth/session` for the part it may
 * hold, {@link PublicSession}: a short-lived access token, its expiry and the
 * user. The refresh token never leaves the server.
 */

/** What the browser may hold: everything in the session except the refresh token. */
export interface PublicSession {
  access_token: string;
  token_type: string;
  expires_in: number;
  /** Unix seconds. */
  expires_at: number;
  user: User;
}

export function toPublicSession(session: Session, user?: User | null): PublicSession {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = session.expires_at ?? nowSeconds + session.expires_in;
  return {
    access_token: session.access_token,
    token_type: session.token_type || 'bearer',
    expires_in: Math.max(0, expiresAt - nowSeconds),
    expires_at: expiresAt,
    user: user ?? session.user,
  };
}

/**
 * Set once per browser, HttpOnly, after the server rewrote the session cookie
 * with `HttpOnly`. A browser signed in before the change still carries the
 * old, script-readable cookie; the first `GET /api/auth/session` rewrites it
 * in place (same name, same value), so nobody is signed out.
 */
export const SESSION_HTTPONLY_MARKER_COOKIE = 'kortix_session_httponly';

async function cookieContext(): Promise<{ panel: boolean; secure: boolean; options: SessionCookieOptions }> {
  const store = await cookies();
  const panel = hasPanelMarker(store);
  const secure = requestIsHttps(await headers());
  return { panel, secure, options: sessionCookieOptions(panel, secure) };
}

/** Expire every session cookie chunk this request carries, and the presence hint. */
export async function expireSessionCookies(): Promise<void> {
  const store = await cookies();
  const { panel, secure, options } = await cookieContext();
  const expired: Array<{ name: string; value: string; options: { maxAge: number } }> = [];
  for (const { name } of store.getAll()) {
    if (!isSessionCookieName(name)) continue;
    store.set(name, '', { ...options, maxAge: 0 });
    expired.push({ name, value: '', options: { maxAge: 0 } });
  }
  const presence = sessionPresenceWrite(expired, panel, secure);
  if (presence) store.set(presence.name, presence.value, presence.options);
}

/**
 * Rewrite the session cookie the request carries with `HttpOnly`, once per
 * browser. No refresh, so no token rotation: the value is unchanged.
 */
export async function upgradeLegacySessionCookies(): Promise<void> {
  const store = await cookies();
  if (store.get(SESSION_HTTPONLY_MARKER_COOKIE)?.value === '1') return;
  const { panel, secure, options } = await cookieContext();
  const rewritten: Array<{ name: string; value: string; options: { maxAge: number } }> = [];
  for (const { name, value } of store.getAll()) {
    if (isSessionCookieName(name) && value) {
      store.set(name, value, { ...options, maxAge: SESSION_COOKIE_MAX_AGE_SECONDS });
      rewritten.push({ name, value, options: { maxAge: SESSION_COOKIE_MAX_AGE_SECONDS } });
    }
  }
  const presence = sessionPresenceWrite(rewritten, panel, secure);
  if (presence) store.set(presence.name, presence.value, presence.options);
  await markSessionCookiesHttpOnly();
}

/** Record that this browser's session cookie is HttpOnly (the server just wrote it). */
export async function markSessionCookiesHttpOnly(): Promise<void> {
  const store = await cookies();
  if (store.get(SESSION_HTTPONLY_MARKER_COOKIE)?.value === '1') return;
  const { options } = await cookieContext();
  store.set(SESSION_HTTPONLY_MARKER_COOKIE, '1', {
    ...options,
    maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
  });
}

export type ServerSessionRead =
  | { status: 'ok'; session: PublicSession | null; refreshed: boolean }
  | { status: 'unavailable'; message: string };

/** A refresh error that proves the session is dead, not that GoTrue was unreachable. */
function isDeadRefresh(error: unknown): boolean {
  return isAuthSessionMissingError(error) || isDeadSessionAuthError(error);
}

/**
 * Read the session from the cookie and make sure the access token lives at
 * least `minTtlSeconds` more (or refresh it unconditionally with `forceRefresh`).
 *
 * This is the only place a browser session is refreshed. The middleware never
 * refreshes (KRTX-2111: a rotation on a response whose Set-Cookie can be lost
 * signs the user out). A `fetch` from the page always applies its response's
 * Set-Cookie, and `lib/auth/browser-session.ts` serializes the calls across
 * tabs: GoTrue refresh tokens are single use.
 *
 * Verdicts follow the rules the browser used before:
 * - a refresh GoTrue refuses (`refresh_token_already_used`, `session_not_found`,
 *   no session) is dead: the cookie is expired and the answer is `null`;
 * - GoTrue unreachable keeps the session while its access token still works;
 * - `getUser` rejecting the token (`isDefinitiveSessionRejection`) is dead;
 *   `getUser` failing at the network keeps the session, unvalidated.
 */
export async function readServerSession(options: {
  minTtlSeconds: number;
  forceRefresh: boolean;
}): Promise<ServerSessionRead> {
  const supabase = await createClient();
  // The token the cookie carried, to tell whether this request rotated it.
  const stored = readUnverifiedSession((await cookies()).getAll(), KORTIX_SUPABASE_AUTH_COOKIE);
  const originalAccessToken = typeof stored?.access_token === 'string' ? stored.access_token : null;

  // getSession() itself refreshes a token inside auth-js's 90 s margin.
  const loaded = await supabase.auth.getSession();
  if (loaded.error) {
    if (isAuthRetryableFetchError(loaded.error)) {
      return { status: 'unavailable', message: loaded.error.message };
    }
    await expireSessionCookies();
    return { status: 'ok', session: null, refreshed: false };
  }
  let session = loaded.data.session;
  if (!session) return { status: 'ok', session: null, refreshed: false };

  const remainingMs = (session.expires_at ?? 0) * 1000 - Date.now();
  if (options.forceRefresh || remainingMs < options.minTtlSeconds * 1000) {
    const refreshed = await supabase.auth.refreshSession();
    if (refreshed.error || !refreshed.data.session) {
      if (!refreshed.error || isDeadRefresh(refreshed.error)) {
        await expireSessionCookies();
        return { status: 'ok', session: null, refreshed: false };
      }
      // Unreachable, rate limited, 5xx: the current token still serves until it expires.
      if (remainingMs <= 0) {
        return { status: 'unavailable', message: refreshed.error.message };
      }
    } else {
      session = refreshed.data.session;
    }
  }

  const validated = await supabase.auth.getUser(session.access_token);
  if (validated.error && isDefinitiveSessionRejection(validated.error)) {
    await expireSessionCookies();
    return { status: 'ok', session: null, refreshed: false };
  }

  return {
    status: 'ok',
    session: toPublicSession(session, validated.error ? null : validated.data.user),
    refreshed: session.access_token !== originalAccessToken,
  };
}

/** The shape `supabase.auth.signOut()` answers, relayed to the browser's sign-out sequence. */
export interface SignOutError {
  name: string;
  message: string;
  status?: number;
}

/**
 * End this browser's session.
 *
 * `scope` `global` and `local` revoke at GoTrue first; `none` only expires the
 * cookie. The cookie is expired in every case, also when GoTrue fails: this
 * browser is signed out either way, and the returned error tells the caller
 * the revoke did not happen.
 */
export async function endServerSession(scope: 'global' | 'local' | 'none'): Promise<SignOutError | null> {
  let error: SignOutError | null = null;
  if (scope !== 'none') {
    try {
      const supabase = await createClient();
      const result = await supabase.auth.signOut({ scope });
      if (result.error) {
        error = {
          name: result.error.name,
          message: result.error.message,
          status: (result.error as { status?: number }).status,
        };
      }
    } catch (thrown) {
      error = {
        name: 'AuthRetryableFetchError',
        message: thrown instanceof Error ? thrown.message : 'Sign-out request failed',
      };
    }
  }
  await expireSessionCookies();
  return error;
}
