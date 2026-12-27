import {
  MOBILE_CALLBACK_FLAG,
  MOBILE_HANDOFF_CODE_PARAM,
  parseMobileHandoffState,
} from '@kortix/shared/mobile-handoff';

export { parseMobileHandoffState };

const KORTIX_CALLBACK_HOSTS = new Set(['kortix.com', 'www.kortix.com', 'staging.kortix.com']);

type MobileSessionHandoffInput = {
  origin: string;
  state: string;
  code: string;
};

/**
 * Build the native-session handoff URL after web authentication (KRTX-6025).
 *
 * The URL carries a short-lived, one-time, PKCE-bound handoff code — never a
 * Supabase access or refresh token. The mobile app keeps the code_verifier for
 * the PKCE challenge inside `state` and exchanges the code at the API for its
 * session. Production uses the verified HTTPS App Link first; local
 * development keeps the custom-scheme callback, carrying the same code and
 * state and no session token.
 */
export function buildMobileSessionHandoffUrl({
  origin,
  state,
  code,
}: MobileSessionHandoffInput): string | null {
  if (!state || !code || !parseMobileHandoffState(state)) return null;

  let url: URL;
  try {
    const candidate = new URL(origin);
    url =
      candidate.protocol === 'https:' && KORTIX_CALLBACK_HOSTS.has(candidate.hostname)
        ? new URL('/auth/callback', candidate)
        : new URL('kortix://auth/callback');
  } catch {
    url = new URL('kortix://auth/callback');
  }

  url.searchParams.set(MOBILE_CALLBACK_FLAG, '1');
  url.searchParams.set('state', state);
  url.searchParams.set(MOBILE_HANDOFF_CODE_PARAM, code);
  return url.toString();
}
