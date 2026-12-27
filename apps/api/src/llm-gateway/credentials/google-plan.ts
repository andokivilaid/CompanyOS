// Google AI Ultra plan login ("Sign in with Google"): a member's personal
// Google AI Ultra plan runs Gemini models through the gateway, without a
// Gemini API key. https://aistudio.google.com/docs/google-ai-plan-in-other-apps
//
//   1. The member opens Google's consent page: an authorization-code request
//      with PKCE for the per-user-quota scope, redirected to a loopback address.
//   2. Google sends the browser to that loopback address, which does not load.
//      The member pastes its address back (`completeGooglePlanSignIn`).
//   3. The code is exchanged at Google's token endpoint with a DPoP proof
//      (RFC 9449, ES256). Google binds the refresh token to that key, so the
//      key is stored with the login and signs every refresh.
//   4. The access token (1 h) is the bearer on Google's OpenAI-compatible
//      Gemini endpoint, the same endpoint a Gemini API key uses.
//
// The login is stored as the `google` provider's own key secret
// (GOOGLE_GENERATIVE_AI_API_KEY) in place of an API key, like an OpenCode
// Console login: sharing, pooling, grants, the picker and disconnect treat
// both forms as one credential.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { isPermanentRefreshRejection, refreshErrorCode } from './codex-core';
import { type FetchImpl, type LoginRefresh, defaultFetch, storedLoginRefresher } from './stored-login';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_PLAN_SCOPE = 'https://www.googleapis.com/auth/generative-language.peruserquota';
/** Google's consent page redirects here. Nothing listens: the member copies the address. */
export const GOOGLE_PLAN_REDIRECT_URI = 'http://127.0.0.1:8765/oauth2callback';
// Access tokens live 1 h; refresh 5 min early.
const REFRESH_WINDOW_MS = 5 * 60 * 1000;

const ACCESS_BLOCKED = 'Google blocked this sign-in. Use the personal Google account (@gmail.com) that has the Google AI Ultra plan, or connect a Gemini API key instead.';
const SCOPE_MISSING = 'Google did not grant access to Gemini. Sign in again and keep "Use your Google Account to access generative AI capabilities" checked.';
const UNAVAILABLE = 'Google sign-in is temporarily unavailable. Try again in a moment.';

export interface GooglePlanLogin {
  type: 'oauth';
  plan: 'google-ai-ultra';
  access: string;
  refresh: string;
  expires: number;
  /** The private key Google bound the refresh token to, and its last DPoP nonce. */
  dpop: { jwk: JsonWebKey; nonce?: string };
}

export type GooglePlanSignInResult = { status: 'failed'; error: string } | { status: 'authorized'; authJson: string };

/** This deployment's Google OAuth client, or null when the sign-in is not set up. */
export function googlePlanClient(): { id: string; secret: string } | null {
  const id = config.GOOGLE_AI_ULTRA_CLIENT_ID;
  const secret = config.GOOGLE_AI_ULTRA_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

/** A new sign-in: Google's consent URL and the handle `completeGooglePlanSignIn` needs. */
export function startGooglePlanSignIn(client: { id: string }): { authorizeUrl: string; handle: string } {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('base64url');
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: client.id,
    redirect_uri: GOOGLE_PLAN_REDIRECT_URI,
    response_type: 'code',
    scope: GOOGLE_PLAN_SCOPE,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
    access_type: 'offline',
    prompt: 'consent',
  }).toString();
  // Both are base64url, so a dot separates them.
  return { authorizeUrl: url.href, handle: `${verifier}.${state}` };
}

/** The code in the address the member pasted, or why there is none. */
export function readGooglePlanCallback(input: string, expectedState: string): { code: string } | { error: string } {
  const page = URL.parse(input.trim(), GOOGLE_PLAN_REDIRECT_URI);
  if (!page) return { error: 'Paste the whole address of the page Google opened after you approved.' };
  // Google shows its own "Access blocked" page instead of redirecting.
  if (page.hostname === 'accounts.google.com' && page.pathname.startsWith('/signin/oauth/error')) return { error: ACCESS_BLOCKED };
  const params = page.searchParams;
  if (params.get('state') !== expectedState) return { error: 'This address belongs to another Google sign-in. Start the sign-in again.' };
  const error = params.get('error');
  if (error === 'access_denied') return { error: 'You canceled the Google sign-in. Nothing was connected.' };
  if (error) return { error: `Google refused the sign-in (${error}). Nothing was connected.` };
  const code = params.get('code');
  return code ? { code } : { error: 'Paste the whole address of the page Google opened after you approved.' };
}

/** Exchange the pasted callback for a stored login. A failure stores nothing and carries no token. */
export async function completeGooglePlanSignIn(
  client: { id: string; secret: string },
  handle: string,
  callback: string,
  fetchImpl: FetchImpl = defaultFetch,
): Promise<GooglePlanSignInResult> {
  const [verifier = '', state = ''] = handle.split('.');
  const read = readGooglePlanCallback(callback, state);
  if ('error' in read) return { status: 'failed', error: read.error };
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' }); // crypto-compat: Google's DPoP token endpoint accepts ES256 (P-256) proofs only
  // Google binds the code to its proof: the jti is the code's SHA-256. A random
  // jti is refused, and the refusal uses up the single-use code.
  // Google unreachable (DNS, reset, timeout) is a failed sign-in to retry, never a 500.
  const token = await requestToken(fetchImpl, privateKey, {
    grant_type: 'authorization_code', code: read.code, code_verifier: verifier,
    redirect_uri: GOOGLE_PLAN_REDIRECT_URI, client_id: client.id, client_secret: client.secret,
  }, { jti: createHash('sha256').update(read.code).digest('base64url') }).catch((err: unknown) => {
    logger.warn('[google-ai-ultra] token endpoint unreachable at sign-in', { error: err instanceof Error ? err.message : String(err) });
    return null;
  });
  if (!token) return { status: 'failed', error: UNAVAILABLE };
  if (!token.ok) return { status: 'failed', error: signInRefusal(token.status, token.code) };
  if (!token.scope?.split(/\s+/).includes(GOOGLE_PLAN_SCOPE)) return { status: 'failed', error: SCOPE_MISSING };
  if (!token.refresh) return { status: 'failed', error: 'Google returned no refresh token. Start the sign-in again.' };
  const login: GooglePlanLogin = {
    type: 'oauth', plan: 'google-ai-ultra', access: token.access, refresh: token.refresh, expires: token.expires,
    // The exchange's nonce is not kept: refreshes get their own.
    dpop: { jwk: privateKey.export({ format: 'jwk' }) },
  };
  return { status: 'authorized', authJson: JSON.stringify(login) };
}

function signInRefusal(status: number, code: string | undefined): string {
  if (status === 403 || code === 'unauthorized_client' || code === 'access_denied') return ACCESS_BLOCKED;
  if (code === 'invalid_scope') return SCOPE_MISSING;
  if (code === 'invalid_grant') return 'Google refused this sign-in: its code expired or was already used. Start the sign-in again.';
  if (status >= 500 || status === 429) return UNAVAILABLE;
  return `Google refused the sign-in (${code ?? `HTTP ${status}`}). Start the sign-in again.`;
}

/** A stored Google AI Ultra plan login, or null for a plain Gemini API key. */
export function parseGooglePlanLogin(value: string): GooglePlanLogin | null {
  if (!value.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(value) as Partial<GooglePlanLogin>;
    return parsed.type === 'oauth' && parsed.plan === 'google-ai-ultra' && typeof parsed.access === 'string' &&
      typeof parsed.refresh === 'string' && typeof parsed.expires === 'number' && typeof parsed.dpop?.jwk === 'object'
      ? parsed as GooglePlanLogin : null;
  } catch {
    return null;
  }
}

/** An RFC 9449 proof for one POST to the token endpoint, signed by the login's key. */
function dpopProof(key: KeyObject, claims: { jti: string; nonce?: string; iat: number }): string {
  const { kty, crv, x, y } = createPublicKey(key).export({ format: 'jwk' });
  const input = [
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty, crv, x, y } }, // crypto-compat: Google's DPoP token endpoint accepts ES256 only
    { ...claims, htm: 'POST', htu: TOKEN_URL },
  ].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

type TokenResult =
  | { ok: true; status: number; access: string; refresh?: string; expires: number; scope?: string; nonce?: string }
  | { ok: false; status: number; code?: string };

/**
 * One token request. Google may ask for a server nonce (`use_dpop_nonce`) or
 * refuse a proof dated by a clock more than 10 s ahead of its own
 * (`invalid_dpop_proof`): each is answered once, in either order, with the
 * nonce or Google's own time. `jti` is fixed for a code exchange, else new per
 * proof.
 */
async function requestToken(
  fetchImpl: FetchImpl, key: KeyObject, form: Record<string, string>, proof: { jti?: string; nonce?: string } = {},
): Promise<TokenResult> {
  const post = async (nonce: string | undefined, iat: number) => {
    const jti = proof.jti ?? randomBytes(16).toString('base64url');
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', DPoP: dpopProof(key, { jti, iat, ...(nonce ? { nonce } : {}) }) },
      body: new URLSearchParams(form).toString(),
    });
    const body: unknown = await res.json().catch(() => null);
    return { res, body, code: refreshErrorCode(body) };
  };
  let nonce = proof.nonce;
  let serverIat: number | undefined;
  const now = () => serverIat ?? Math.floor(Date.now() / 1000);
  let answer = await post(nonce, now());
  for (let retry = 0; retry < 2; retry++) {
    const askedNonce = answer.res.headers.get('dpop-nonce');
    const serverMs = Date.parse(answer.res.headers.get('date') ?? '');
    if (answer.code === 'use_dpop_nonce' && askedNonce && askedNonce !== nonce) nonce = askedNonce;
    else if (answer.code === 'invalid_dpop_proof' && serverIat === undefined && Number.isFinite(serverMs)) serverIat = Math.floor(serverMs / 1000);
    else break;
    answer = await post(nonce, now());
  }
  const { res, body, code } = answer;
  const tokens = typeof body === 'object' && body !== null ? new Map(Object.entries(body)) : new Map<string, unknown>();
  const access = tokens.get('access_token');
  const expiresIn = tokens.get('expires_in');
  if (!res.ok || typeof access !== 'string' || !access || typeof expiresIn !== 'number' || expiresIn <= 0) {
    return { ok: false, status: res.status, code };
  }
  const refresh = tokens.get('refresh_token');
  const scope = tokens.get('scope');
  const nextNonce = res.headers.get('dpop-nonce') ?? nonce;
  return {
    ok: true, status: res.status, access, expires: Date.now() + expiresIn * 1000,
    ...(typeof refresh === 'string' ? { refresh } : {}),
    ...(typeof scope === 'string' ? { scope } : {}),
    ...(nextNonce ? { nonce: nextNonce } : {}),
  };
}

async function refreshGooglePlanLogin(current: GooglePlanLogin, fetchImpl: FetchImpl): Promise<LoginRefresh<GooglePlanLogin>> {
  const client = googlePlanClient();
  if (!client) return { ok: false, status: 0, code: 'client_not_configured', permanent: false };
  const token = await requestToken(fetchImpl, createPrivateKey({ key: current.dpop.jwk, format: 'jwk' }), {
    grant_type: 'refresh_token', refresh_token: current.refresh, client_id: client.id, client_secret: client.secret,
  }, current.dpop.nonce ? { nonce: current.dpop.nonce } : {});
  if (!token.ok) {
    // A 403 or `unauthorized_client` is Google refusing this client the login: signing in again is the only fix.
    const permanent = token.status === 403 || token.code === 'unauthorized_client' || isPermanentRefreshRejection(token.status, token.code);
    return { ok: false, status: token.status, code: token.code, permanent };
  }
  return {
    ok: true,
    status: token.status,
    next: {
      ...current,
      access: token.access,
      refresh: token.refresh ?? current.refresh,
      expires: token.expires,
      dpop: { jwk: current.dpop.jwk, ...(token.nonce ? { nonce: token.nonce } : {}) },
    },
  };
}

const googlePlanLogins = storedLoginRefresher<GooglePlanLogin>({
  audit: 'google_ai_ultra',
  isProvider: (providerId) => providerId === 'google',
  refreshWindowMs: REFRESH_WINDOW_MS,
  parse: parseGooglePlanLogin,
  refresh: refreshGooglePlanLogin,
  failure: (code, status) => new Error(`Google AI Ultra login refresh failed (${code ?? status})`),
});

/** The login to send now: refreshed when it expires within 5 minutes. A failed refresh keeps serving a token that has not expired yet. */
export const resolveGooglePlanLogin = googlePlanLogins.resolve;

/** After Google refused a plan token (401): the stored login another request already replaced, else one forced refresh. */
export const refreshRefusedGooglePlanLogin = googlePlanLogins.refreshRefused;
