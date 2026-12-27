export const ENVIRONMENT_PROTECTION_USERNAME = 'kortix';
export const ENVIRONMENT_HEALTH_PATH = '/api/health';
/** RFC 9116: the disclosure policy is public by definition, also on gated environments. */
const SECURITY_TXT_PATH = '/.well-known/security.txt';
export const ENVIRONMENT_ACCESS_COOKIE = '__Secure-kortix_test_access';

/**
 * The Supabase auth callback routes. The verify→callback hop is a cross-site
 * top-level redirect whose request can arrive without the access cookie; a
 * gate 401 there consumes the single-use code and the sign-in link burns with
 * no session established. The routes carry their own boundary — the PKCE code
 * is useless without the verifier only the requesting browser holds, and every
 * page behind sign-in stays gated — so the environment gate adds nothing on
 * them and must never interrupt the exchange.
 */
const ENVIRONMENT_CALLBACK_PATHS = ['/auth/callback', '/auth/mobile/callback'];

/**
 * The setup guide, the loop guides and the CLI installer. A coding agent on a
 * developer's computer fetches them with `curl` from the prompt copied on this
 * deployment, so a gate 401 there stops the setup at its first step. They are
 * the same text the public repository holds and reveal nothing of the gated
 * app; every page stays gated.
 */
const ENVIRONMENT_SETUP_GUIDE_PATH = /^\/(?:setup\.md|factory\.md|install(?:\.sh)?|loops\/[^/]+\.md)$/;

export interface EnvironmentProtectionInput {
  enabled: string | undefined;
  password: string | undefined;
  authorization: string | null;
  accessCookie?: string;
  expectedAccessCookie?: string;
  pathname: string;
}

export type EnvironmentProtectionResult =
  | { allowed: true; source: 'disabled' | 'health' | 'security-txt' | 'auth-callback' | 'setup-guide' | 'cookie' | 'basic' }
  | { allowed: false; reason: 'credentials_required' | 'configuration_error' };

function safeEqual(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function decodeBasicAuthorization(authorization: string | null): string | null {
  if (!authorization?.startsWith('Basic ')) return null;
  try {
    return atob(authorization.slice('Basic '.length));
  } catch {
    return null;
  }
}

const derivedCookieCache = new Map<string, Promise<string>>();

export function deriveEnvironmentAccessCookie(password: string): Promise<string> {
  const cached = derivedCookieCache.get(password);
  if (cached) return cached;
  const promise = (async () => {
    const input = new TextEncoder().encode(`kortix-test-access:${password}`);
    const digest = await crypto.subtle.digest('SHA-256', input);
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
  })();
  if (derivedCookieCache.size >= 4) {
    const oldest = derivedCookieCache.keys().next().value;
    if (oldest !== undefined) derivedCookieCache.delete(oldest);
  }
  derivedCookieCache.set(password, promise);
  return promise;
}

/**
 * Protect non-production deployments with one shared HTTP Basic credential.
 * The health path stays public so the ECS target group can evaluate task health.
 */
export function authorizeEnvironment(
  input: EnvironmentProtectionInput,
): EnvironmentProtectionResult {
  if (input.pathname === ENVIRONMENT_HEALTH_PATH) {
    return { allowed: true, source: 'health' };
  }
  if (input.pathname === SECURITY_TXT_PATH) {
    return { allowed: true, source: 'security-txt' };
  }
  if (ENVIRONMENT_CALLBACK_PATHS.includes(input.pathname)) {
    return { allowed: true, source: 'auth-callback' };
  }
  if (ENVIRONMENT_SETUP_GUIDE_PATH.test(input.pathname)) {
    return { allowed: true, source: 'setup-guide' };
  }
  if (input.enabled !== 'true') {
    return { allowed: true, source: 'disabled' };
  }
  if (!input.password) {
    return { allowed: false, reason: 'configuration_error' };
  }

  if (
    input.accessCookie &&
    input.expectedAccessCookie &&
    safeEqual(input.accessCookie, input.expectedAccessCookie)
  ) {
    return { allowed: true, source: 'cookie' };
  }

  const decoded = decodeBasicAuthorization(input.authorization);
  if (!decoded) return { allowed: false, reason: 'credentials_required' };

  const separator = decoded.indexOf(':');
  if (separator < 0) return { allowed: false, reason: 'credentials_required' };
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);

  if (safeEqual(username, ENVIRONMENT_PROTECTION_USERNAME) && safeEqual(password, input.password)) {
    return { allowed: true, source: 'basic' };
  }
  return { allowed: false, reason: 'credentials_required' };
}
