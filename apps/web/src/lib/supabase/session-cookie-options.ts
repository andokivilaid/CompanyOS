import { KORTIX_SESSION_PRESENT_COOKIE, KORTIX_SUPABASE_AUTH_COOKIE } from './constants';
import { authCookieOptions, type AuthCookieOptions } from './panel-cookies';

/**
 * Attributes of the Supabase session cookie (`sb-kortix-auth-token[.N]`) and
 * of its PKCE `-code-verifier` cookie.
 *
 * Only the server writes them, so they are `HttpOnly`: no script in the page
 * can read the refresh token (CASA ASVS 2.3.2). The browser gets a short-lived
 * access token from `GET /api/auth/session` and keeps it in memory
 * (`lib/auth/browser-session.ts`). The Kortix in Chrome side panel keeps its
 * partitioned attributes (`panel-cookies.ts`).
 */
export interface SessionCookieOptions extends AuthCookieOptions {
  httpOnly: true;
}

export function sessionCookieOptions(panel: boolean, secure: boolean): SessionCookieOptions {
  return { ...authCookieOptions(panel, secure), httpOnly: true };
}

interface HeaderReader {
  get(name: string): string | null;
}

/**
 * True when the visitor reached the app over HTTPS, so the session cookie gets
 * `Secure`.
 *
 * The edge forwards the visitor's scheme in `x-forwarded-proto` (client hop
 * leftmost) or Cloudflare's `cf-visitor`, the same two signals the middleware's
 * HTTPS redirect reads. Next dev stamps `x-forwarded-proto: http`, so a local
 * stack on plain HTTP gets a cookie the browser keeps. With neither header the
 * build decides: production assumes HTTPS.
 */
export function requestIsHttps(headers: HeaderReader): boolean {
  const forwardedProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (forwardedProto) return forwardedProto === 'https';
  try {
    const scheme = JSON.parse(headers.get('cf-visitor') ?? '')?.scheme;
    if (typeof scheme === 'string') return scheme === 'https';
  } catch {
    // No or malformed cf-visitor: fall through to the build default.
  }
  return process.env.NODE_ENV === 'production';
}

/** `sb-kortix-auth-token` and its chunks `sb-kortix-auth-token.0`, `.1`, … (not the PKCE verifier). */
export function isSessionCookieName(name: string): boolean {
  return (
    name === KORTIX_SUPABASE_AUTH_COOKIE ||
    (name.startsWith(`${KORTIX_SUPABASE_AUTH_COOKIE}.`) &&
      /^\d+$/.test(name.slice(KORTIX_SUPABASE_AUTH_COOKIE.length + 1)))
  );
}

/** @supabase/ssr's own lifetime for the session cookie. */
export const SESSION_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

export interface CookieWrite {
  name: string;
  value: string;
  options: AuthCookieOptions & { maxAge: number };
}

/**
 * The presence-hint write ({@link KORTIX_SESSION_PRESENT_COOKIE}) that mirrors a
 * batch of session cookie writes, or null when the batch does not touch the
 * session cookie. Present when any chunk is written with a value; expired when
 * the batch only removes chunks (a sign-out).
 */
export function sessionPresenceWrite(
  cookiesToSet: ReadonlyArray<{ name: string; value: string; options?: { maxAge?: number } }>,
  panel: boolean,
  secure: boolean,
): CookieWrite | null {
  const session = cookiesToSet.filter((cookie) => isSessionCookieName(cookie.name));
  if (session.length === 0) return null;
  const present = session.some((cookie) => cookie.value !== '' && (cookie.options?.maxAge ?? 1) > 0);
  return {
    name: KORTIX_SESSION_PRESENT_COOKIE,
    value: present ? '1' : '',
    options: { ...authCookieOptions(panel, secure), maxAge: present ? SESSION_COOKIE_MAX_AGE_SECONDS : 0 },
  };
}
