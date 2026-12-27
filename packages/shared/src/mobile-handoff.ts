/**
 * The native-app web sign-in handoff: a mobile callback carries an opaque app
 * state that also names the SHA-256 PKCE challenge (`<state>.<challenge>`).
 * The app keeps the verifier; any code minted for this handoff is redeemable
 * only with it, so an intercepted custom-scheme callback yields a one-time,
 * verifier-bound authorization code instead of session tokens (KRTX-6025).
 */
export const MOBILE_CALLBACK_FLAG = 'mobile_callback';
export const MOBILE_HANDOFF_CODE_PARAM = 'handoff_code';

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function isPkceVerifier(value: string | null | undefined): value is string {
  return typeof value === 'string' && PKCE_VERIFIER.test(value);
}

export function buildMobileHandoffState(opaqueState: string, codeChallenge: string): string {
  if (!opaqueState || /[\s.]/.test(opaqueState)) throw new Error('invalid mobile handoff state');
  if (!PKCE_CHALLENGE.test(codeChallenge)) throw new Error('invalid PKCE code challenge');
  return `${opaqueState}.${codeChallenge}`;
}

/**
 * The full opaque state and the PKCE challenge it names, or null when the
 * value is absent or not a challenge-bound handoff state.
 */
export function parseMobileHandoffState(
  value: string | null | undefined,
): { state: string; codeChallenge: string } | null {
  if (!value) return null;
  const separator = value.lastIndexOf('.');
  if (separator <= 0) return null;
  const codeChallenge = value.slice(separator + 1);
  if (!PKCE_CHALLENGE.test(codeChallenge)) return null;
  return { state: value, codeChallenge };
}
