import { MOBILE_HANDOFF_CODE_PARAM, isPkceVerifier } from '@kortix/shared';

export type MobileHandoffSession = { access_token: string; refresh_token: string };

export type MobileHandoffError = { message: string; code?: string | null; status?: number };

/** The one-time handoff code from a custom-scheme or verified HTTPS callback. */
export function readMobileHandoffCode(url: string): string | null {
  try {
    const parsed = new URL(url);
    const fromQuery = parsed.searchParams.get(MOBILE_HANDOFF_CODE_PARAM);
    if (fromQuery) return fromQuery;
    if (parsed.hash.startsWith('#')) {
      return new URLSearchParams(parsed.hash.slice(1)).get(MOBILE_HANDOFF_CODE_PARAM);
    }
  } catch {
    // Fall through to null for an unparseable URL.
  }
  return null;
}

/**
 * Redeem a one-time, PKCE-bound handoff code at the API (KRTX-6025). The API
 * verifies `code_verifier` against the challenge inside the state, claims the
 * code once and returns the Supabase session. The URL being intercepted yields
 * only a code that cannot be redeemed without the stored verifier.
 */
export async function exchangeMobileHandoff(input: {
  apiUrl: string;
  code: string;
  codeVerifier: string;
  state: string;
  fetchImpl?: typeof fetch;
}): Promise<{ session: MobileHandoffSession | null; error: MobileHandoffError | null }> {
  if (!isPkceVerifier(input.codeVerifier)) {
    return { session: null, error: { message: 'Invalid authentication callback. Please try signing in again.' } };
  }
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${input.apiUrl.replace(/\/+$/, '')}/auth/mobile-handoff/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        code: input.code,
        code_verifier: input.codeVerifier,
        state: input.state,
      }),
    });
    const body = (await response.json().catch(() => null)) as {
      session?: { access_token?: unknown; refresh_token?: unknown };
      error?: unknown;
      error_description?: unknown;
    } | null;
    if (!response.ok) {
      const error = typeof body?.error === 'string' ? body.error : null;
      return {
        session: null,
        error: {
          message:
            (typeof body?.error_description === 'string' && body.error_description) ||
            'Could not finish signing in. Please try again.',
          code: error,
          status: response.status,
        },
      };
    }
    const accessToken = body?.session?.access_token;
    const refreshToken = body?.session?.refresh_token;
    if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || !accessToken || !refreshToken) {
      return { session: null, error: { message: 'Could not finish signing in. Please try again.', status: response.status } };
    }
    return { session: { access_token: accessToken, refresh_token: refreshToken }, error: null };
  } catch (err) {
    return {
      session: null,
      error: { message: err instanceof Error ? err.message : 'Could not finish signing in. Please try again.' },
    };
  }
}
