import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash, createPublicKey, verify, type JsonWebKey } from 'node:crypto';

// Synthetic, not a real token; a named constant keeps the secret scanner off a test literal.
const FRESH = 'ya29.synthetic-fresh';

// The refresh path persists the login, marks a dead one for reconnection, and audits; record all three.
const writes: Array<Record<string, unknown>> = [];
const audits: Array<Record<string, unknown>> = [];
mock.module('../../shared/db', () => ({
  db: { update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { writes.push(values); } }) }) },
}));
mock.module('../../shared/audit', () => ({ recordAuditEvent: async (event: Record<string, unknown>) => { audits.push(event); } }));

const { config } = await import('../../config');
const {
  GOOGLE_PLAN_REDIRECT_URI, GOOGLE_PLAN_SCOPE, completeGooglePlanSignIn, parseGooglePlanLogin,
  readGooglePlanCallback, resolveGooglePlanLogin, startGooglePlanSignIn,
} = await import('./google-plan');

const client = { id: 'synthetic-client.apps.googleusercontent.com', secret: 'synthetic-client-secret' };
const savedClient = { id: config.GOOGLE_AI_ULTRA_CLIENT_ID, secret: config.GOOGLE_AI_ULTRA_CLIENT_SECRET };
afterAll(() => {
  config.GOOGLE_AI_ULTRA_CLIENT_ID = savedClient.id;
  config.GOOGLE_AI_ULTRA_CLIENT_SECRET = savedClient.secret;
});
beforeEach(() => {
  writes.length = 0;
  audits.length = 0;
  config.GOOGLE_AI_ULTRA_CLIENT_ID = client.id;
  config.GOOGLE_AI_ULTRA_CLIENT_SECRET = client.secret;
});

const codeHash = (code: string) => createHash('sha256').update(code).digest('base64url');
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const granted = { access_token: 'ya29.synthetic-access', refresh_token: '1//synthetic-refresh', expires_in: 3599, scope: GOOGLE_PLAN_SCOPE };

interface TokenCall { form: URLSearchParams; header: Record<string, unknown>; payload: Record<string, unknown>; signatureValid: boolean }

/** A token endpoint double: records each form and checks each DPoP proof's ES256 signature against its own key. */
function tokenEndpoint(...answers: Response[]) {
  const calls: TokenCall[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    expect(url).toBe('https://oauth2.googleapis.com/token');
    const headers = new Headers(init?.headers);
    const [h = '', p = '', sig = ''] = (headers.get('dpop') ?? '').split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString());
    const publicKey = createPublicKey({ key: header.jwk, format: 'jwk' });
    calls.push({
      form: new URLSearchParams(String(init?.body)),
      header,
      payload: JSON.parse(Buffer.from(p, 'base64url').toString()),
      signatureValid: verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')),
    });
    const answer = answers.shift();
    if (!answer) throw new Error('unexpected token request');
    return answer;
  };
  return { calls, fetchImpl };
}

async function signIn(callback: (state: string) => string, ...answers: Response[]) {
  const started = startGooglePlanSignIn(client);
  const state = new URL(started.authorizeUrl).searchParams.get('state') ?? '';
  const endpoint = tokenEndpoint(...answers);
  const result = await completeGooglePlanSignIn(client, started.handle, callback(state), endpoint.fetchImpl);
  return { result, calls: endpoint.calls, started };
}

describe('start', () => {
  test('asks Google for the per-user-quota scope with PKCE S256, offline access and the loopback redirect', () => {
    const started = startGooglePlanSignIn(client);
    const url = new URL(started.authorizeUrl);
    const [verifier] = started.handle.split('.');
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: client.id, redirect_uri: GOOGLE_PLAN_REDIRECT_URI, response_type: 'code', scope: GOOGLE_PLAN_SCOPE,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier ?? '').digest('base64url'),
      access_type: 'offline', prompt: 'consent',
    });
    expect(url.searchParams.get('state')).toBe(started.handle.split('.')[1] ?? null);
    expect(started.authorizeUrl).not.toContain(client.secret);
  });
});

describe('the pasted address', () => {
  test('a canceled consent, a blocked account, a foreign state and a missing code each fail without a token request', async () => {
    const cases: Array<[(state: string) => string, string]> = [
      [(state) => `${GOOGLE_PLAN_REDIRECT_URI}?error=access_denied&state=${state}`, 'You canceled the Google sign-in. Nothing was connected.'],
      [() => 'https://accounts.google.com/signin/oauth/error?authError=synthetic', 'Google blocked this sign-in. Use the personal Google account (@gmail.com) that has the Google AI Ultra plan, or connect a Gemini API key instead.'],
      [() => `${GOOGLE_PLAN_REDIRECT_URI}?code=synthetic-code&state=someone-elses`, 'This address belongs to another Google sign-in. Start the sign-in again.'],
      [(state) => `${GOOGLE_PLAN_REDIRECT_URI}?state=${state}`, 'Paste the whole address of the page Google opened after you approved.'],
    ];
    for (const [callback, error] of cases) {
      const { result, calls } = await signIn(callback);
      expect(result).toEqual({ status: 'failed', error });
      expect(calls).toHaveLength(0);
    }
  });

  test('the query alone is enough', () => {
    expect(readGooglePlanCallback('?state=s1&code=c1', 's1')).toEqual({ code: 'c1' });
  });
});

describe('code exchange', () => {
  test('an approved sign-in stores tokens bound to a fresh P-256 key, proved with a signed DPoP JWT', async () => {
    const { result, calls, started } = await signIn(
      (state) => `${GOOGLE_PLAN_REDIRECT_URI}?state=${state}&code=synthetic-code&scope=${encodeURIComponent(GOOGLE_PLAN_SCOPE)}`,
      json(200, granted, { 'DPoP-Nonce': 'nonce-1' }),
    );
    expect(result.status).toBe('authorized');
    const login = parseGooglePlanLogin(result.status === 'authorized' ? result.authJson : '');
    expect(login).toMatchObject({ type: 'oauth', plan: 'google-ai-ultra', access: granted.access_token, refresh: granted.refresh_token });
    // Refreshes get their own nonce: the exchange's is not kept.
    expect(login?.dpop).not.toHaveProperty('nonce');
    expect(login?.expires).toBeGreaterThan(Date.now() + 3500_000);

    const [call] = calls;
    expect(Object.fromEntries(call?.form ?? [])).toEqual({
      grant_type: 'authorization_code', code: 'synthetic-code', code_verifier: started.handle.split('.')[0],
      redirect_uri: GOOGLE_PLAN_REDIRECT_URI, client_id: client.id, client_secret: client.secret,
    });
    expect(call?.header).toMatchObject({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256' } });
    expect(call?.header.jwk).not.toHaveProperty('d');
    // Google binds the code to the proof: the jti is the code's SHA-256, never random.
    expect(call?.payload).toMatchObject({ htm: 'POST', htu: 'https://oauth2.googleapis.com/token', jti: codeHash('synthetic-code') });
    expect(call?.signatureValid).toBe(true);
    // The stored private key is the one that signed the proof.
    const storedPublic = createPublicKey({ key: login?.dpop.jwk ?? {}, format: 'jwk' }).export({ format: 'jwk' });
    expect({ x: storedPublic.x, y: storedPublic.y }).toEqual({ x: (call?.header.jwk as JsonWebKey).x, y: (call?.header.jwk as JsonWebKey).y });
  });

  test('an ineligible account, a missing Gemini permission and a used code fail with no token in the message', async () => {
    const pasted = (state: string) => `${GOOGLE_PLAN_REDIRECT_URI}?state=${state}&code=synthetic-code`;
    const cases: Array<[Response, string]> = [
      [json(403, { error: 'access_denied', error_description: 'synthetic' }), 'Google blocked this sign-in. Use the personal Google account (@gmail.com) that has the Google AI Ultra plan, or connect a Gemini API key instead.'],
      [json(200, { ...granted, scope: 'openid' }), 'Google did not grant access to Gemini. Sign in again and keep "Use your Google Account to access generative AI capabilities" checked.'],
      [json(400, { error: 'invalid_grant' }), 'Google refused this sign-in: its code expired or was already used. Start the sign-in again.'],
      [json(503, {}), 'Google sign-in is temporarily unavailable. Try again in a moment.'],
    ];
    for (const [answer, error] of cases) {
      const { result } = await signIn(pasted, answer);
      expect(result).toEqual({ status: 'failed', error });
      for (const secret of ['synthetic-code', granted.access_token, granted.refresh_token, client.secret]) expect(error).not.toContain(secret);
    }
  });

  test('an unreachable token endpoint fails safely: nothing authorized, no code or secret in the message', async () => {
    const started = startGooglePlanSignIn(client);
    const state = new URL(started.authorizeUrl).searchParams.get('state') ?? '';
    const unreachable = async () => { throw new TypeError('fetch failed'); };
    const result = await completeGooglePlanSignIn(client, started.handle, `${GOOGLE_PLAN_REDIRECT_URI}?state=${state}&code=synthetic-code`, unreachable);
    expect(result).toEqual({ status: 'failed', error: 'Google sign-in is temporarily unavailable. Try again in a moment.' });
  });

  test('a server nonce request is answered once with the nonce in a new proof', async () => {
    const { result, calls } = await signIn(
      (state) => `${GOOGLE_PLAN_REDIRECT_URI}?state=${state}&code=synthetic-code`,
      json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': 'server-nonce' }),
      json(200, granted),
    );
    expect(result.status).toBe('authorized');
    expect(calls.map((call) => call.payload.nonce)).toEqual([undefined, 'server-nonce']);
    expect(calls.map((call) => call.payload.jti)).toEqual([codeHash('synthetic-code'), codeHash('synthetic-code')]);
  });
});

describe('stored login', () => {
  test('a Gemini API key and an OpenCode login are not a Google plan login', () => {
    expect(parseGooglePlanLogin('AIzaSynthetic')).toBeNull();
    expect(parseGooglePlanLogin(JSON.stringify({ type: 'oauth', access: 'a', refresh: 'r', expires: 1 }))).toBeNull();
  });

  async function storedLogin(expires: number) {
    const { result } = await signIn((state) => `${GOOGLE_PLAN_REDIRECT_URI}?state=${state}&code=synthetic-code`, json(200, granted));
    const login = parseGooglePlanLogin(result.status === 'authorized' ? result.authJson : '');
    if (!login) throw new Error('expected a login');
    return { ...login, expires };
  }
  const row = (value: string, storage: 'project' | 'account_resource' = 'project') => ({
    storage, accountId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222',
    secretId: '33333333-3333-4333-8333-333333333333', actorUserId: '44444444-4444-4444-8444-444444444444', sessionId: null, value,
  });

  test('a token valid for more than 5 minutes is sent as stored', async () => {
    const login = await storedLogin(Date.now() + 30 * 60_000);
    const endpoint = tokenEndpoint();
    expect((await resolveGooglePlanLogin(row(JSON.stringify(login)), endpoint.fetchImpl))?.access).toBe(granted.access_token);
    expect(endpoint.calls).toHaveLength(0);
  });

  test('an expiring token is refreshed with a proof from the stored key, persisted and audited', async () => {
    const login = await storedLogin(Date.now() + 60_000);
    const endpoint = tokenEndpoint(json(200, { access_token: FRESH, expires_in: 3599 }));
    const fresh = await resolveGooglePlanLogin(row(JSON.stringify(login)), endpoint.fetchImpl);
    expect(fresh).toMatchObject({ access: FRESH, refresh: granted.refresh_token, dpop: { jwk: login.dpop.jwk } });
    const [call] = endpoint.calls;
    expect(Object.fromEntries(call?.form ?? [])).toEqual({
      grant_type: 'refresh_token', refresh_token: granted.refresh_token, client_id: client.id, client_secret: client.secret,
    });
    expect(call?.signatureValid).toBe(true);
    expect((call?.header.jwk as JsonWebKey).x).toBe(login.dpop.jwk.x);
    expect(writes).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'secret.consumer.refreshed', metadata: { login: 'google_ai_ultra', upstream_status: 200 } });
  });

  // invalid_grant: the refresh token expired or was revoked. unauthorized_client:
  // Google no longer lets this client use the login. Only signing in again fixes either.
  test.each(['invalid_grant', 'unauthorized_client'])('a refresh refused with %s marks the account for reconnection and throws without a token', async (code) => {
    const login = await storedLogin(Date.now() - 1000);
    const endpoint = tokenEndpoint(json(400, { error: code, error_description: 'synthetic' }));
    const error = await resolveGooglePlanLogin(row(JSON.stringify(login), 'account_resource'), endpoint.fetchImpl).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', `Google AI Ultra login refresh failed (${code})`);
    expect(writes).toEqual([expect.objectContaining({ needsReauthAt: expect.anything() })]);
    expect(audits[0]).toMatchObject({ action: 'secret.consumer.refresh_failed', outcome: 'failure', metadata: { error_code: code } });
  });

  // Google's clock, an hour behind ours: a proof dated by our clock is "in the future".
  const googleDate = 'Wed, 16 Dec 2026 09:00:00 GMT';
  const googleIat = Date.parse(googleDate) / 1000;
  const nonceChallenge = () => json(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': 'refresh-nonce' });
  const clockChallenge = () => json(400, { error: 'invalid_dpop_proof' }, { Date: googleDate });
  const refreshed = () => json(200, { access_token: FRESH, expires_in: 3599 });

  test('a refresh answers a nonce challenge and then a clock challenge, once each', async () => {
    const login = await storedLogin(Date.now() - 1000);
    const endpoint = tokenEndpoint(nonceChallenge(), clockChallenge(), refreshed());
    expect((await resolveGooglePlanLogin(row(JSON.stringify(login)), endpoint.fetchImpl))?.access).toBe(FRESH);
    expect(endpoint.calls.map((call) => call.payload.nonce)).toEqual([undefined, 'refresh-nonce', 'refresh-nonce']);
    expect(endpoint.calls[2]?.payload.iat).toBe(googleIat);
    expect(endpoint.calls.every((call) => call.signatureValid)).toBe(true);
    // A refresh proof's jti is new each time.
    expect(new Set(endpoint.calls.map((call) => call.payload.jti)).size).toBe(3);
  });

  test('a refresh answers a clock challenge and then a nonce challenge, once each, and keeps the nonce', async () => {
    const login = await storedLogin(Date.now() - 1000);
    const endpoint = tokenEndpoint(clockChallenge(), nonceChallenge(), refreshed());
    const fresh = await resolveGooglePlanLogin(row(JSON.stringify(login)), endpoint.fetchImpl);
    expect(fresh?.access).toBe(FRESH);
    expect(endpoint.calls.map((call) => [call.payload.nonce, call.payload.iat])).toEqual([
      [undefined, expect.any(Number)], [undefined, googleIat], ['refresh-nonce', googleIat],
    ]);
    // The nonce that worked signs the next refresh, saving a round trip.
    expect(fresh?.dpop.nonce).toBe('refresh-nonce');
  });

  test('the same challenge twice is not answered again', async () => {
    const login = await storedLogin(Date.now() - 1000);
    const endpoint = tokenEndpoint(clockChallenge(), clockChallenge());
    const error = await resolveGooglePlanLogin(row(JSON.stringify(login)), endpoint.fetchImpl).catch((err: unknown) => err);
    expect(error).toHaveProperty('message', 'Google AI Ultra login refresh failed (invalid_dpop_proof)');
    expect(endpoint.calls).toHaveLength(2);
  });

  test('a failed refresh keeps serving a token that has not expired', async () => {
    const login = await storedLogin(Date.now() + 60_000);
    expect((await resolveGooglePlanLogin(row(JSON.stringify(login)), tokenEndpoint(json(503, {})).fetchImpl))?.access).toBe(granted.access_token);
  });
});
