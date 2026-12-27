import { issueMobileHandoffCode as requestMobileHandoffCode } from '@kortix/sdk';
import { buildMobileSessionHandoffUrl, parseMobileHandoffState } from './mobile-handoff';
import { getServerPublicEnv } from '@/lib/public-env-server';

/**
 * Mint a one-time, PKCE-bound mobile handoff code for this web session. The
 * API seals the refresh token under its own key; the browser only ever sees
 * the opaque code (KRTX-6025).
 */
export async function issueMobileHandoffCode(input: {
  state: string;
  accessToken: string;
  refreshToken: string;
  forwardedFor?: string | null;
}): Promise<string | null> {
  if (!input.accessToken || !input.refreshToken || !parseMobileHandoffState(input.state)) return null;
  const backendUrl = process.env.BACKEND_URL || getServerPublicEnv().BACKEND_URL;
  if (!backendUrl) return null;
  try {
    const body = await requestMobileHandoffCode(
      {
        refreshToken: input.refreshToken,
        state: input.state,
        forwardedFor: input.forwardedFor,
      },
      {
        backendUrl,
        accessToken: input.accessToken,
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      },
    );
    return typeof body.code === 'string' && body.code ? body.code : null;
  } catch {
    return null;
  }
}

export async function createMobileHandoffUrl(input: {
  origin: string;
  state: string;
  accessToken: string;
  refreshToken: string;
  forwardedFor?: string | null;
}): Promise<string | null> {
  const code = await issueMobileHandoffCode(input);
  if (!code) return null;
  return buildMobileSessionHandoffUrl({ origin: input.origin, state: input.state, code });
}
