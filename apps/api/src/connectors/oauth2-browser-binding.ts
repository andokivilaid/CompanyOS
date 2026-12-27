import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

/**
 * An OAuth sign-in is bound to the browser that started it. The start sets an
 * HttpOnly, SameSite=Lax cookie with a random secret, scoped to the callback
 * path. The session stores only the secret's hash, next to the PKCE verifier.
 * The callback completes only when the browser sends the same secret, so a
 * provider URL opened in another browser (a forwarded link, a leaked URL)
 * cannot put that browser's account on the starter's connection.
 */

/** How long the binding cookie lives: the authorization session's own lifetime. */
export const BROWSER_BINDING_TTL_SECONDS = 600;

export function newBrowserBinding(): string {
  return randomBytes(32).toString('base64url');
}

export function browserBoundVerifier(verifier: string, browserBinding: string): string {
  return JSON.stringify({ verifier, browserHash: createHash('sha256').update(browserBinding).digest('hex') });
}

/** A verifier stored without a browser hash predates the binding: it never matches. */
export function browserBindingMatches(verifier: string, binding?: string): boolean {
  if (!verifier.startsWith('{') || !binding) return false;
  const bound = JSON.parse(verifier) as { browserHash?: unknown };
  return typeof bound.browserHash === 'string' && createHash('sha256').update(binding).digest('hex') === bound.browserHash;
}

export function unboundVerifier(value: string): string {
  return value.startsWith('{') ? (JSON.parse(value) as { verifier: string }).verifier : value;
}

/**
 * One cookie per sign-in, named after its state, so two sign-ins in flight in
 * one browser never overwrite each other's secret.
 */
export function browserBindingCookieName(stateHash: string): string {
  return `kortix_oauth_${stateHash.slice(0, 16)}`;
}

export function setBrowserBindingCookie(
  c: Context,
  input: { stateHash: string; browserBinding: string; callbackUrl: string },
): void {
  // Behind the load balancer c.req.url is http and has no public path prefix:
  // the cookie takes its path and Secure flag from the public callback URL.
  const callback = new URL(input.callbackUrl);
  setCookie(c, browserBindingCookieName(input.stateHash), input.browserBinding, {
    httpOnly: true,
    secure: callback.protocol === 'https:',
    sameSite: 'Lax',
    path: callback.pathname,
    maxAge: BROWSER_BINDING_TTL_SECONDS,
  });
}

/** The binding secret this browser holds for the callback's `state`. */
export function readBrowserBindingCookie(c: Context, state: string): string | undefined {
  return getCookie(c, browserBindingCookieName(createHash('sha256').update(state).digest('hex')));
}
