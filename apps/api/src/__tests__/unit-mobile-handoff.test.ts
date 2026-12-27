// KRTX-6025: the one-time, PKCE-bound mobile handoff exchange. A handoff code
// is sealed for one user and one code_verifier; a missing, forged, expired,
// replayed or wrong-verifier exchange is refused.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { Hono } from 'hono';

const testConfig: Record<string, unknown> = {
  SUPABASE_URL: 'http://supabase.internal:8000',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-jwt',
  API_KEY_SECRET: 'synthetic-api-key-secret',
  API_KEY_SECRET_PREVIOUS: undefined,
  FRONTEND_URL: 'https://app.example',
};
mock.module('../config', () => ({ config: testConfig }));
const claims = new Set<string>();
mock.module('../shared/db', () => ({
  db: {
    execute: async (query: SQL) => {
      const rendered = new PgDialect().sqlToQuery(query);
      const digest = rendered.params[0];
      if (typeof digest !== 'string') throw new Error('missing token digest');
      if (claims.has(digest)) return [];
      claims.add(digest);
      return [{ token_hash: digest }];
    },
  },
}));
mock.module('../middleware/auth-audit', () => ({
  auditLoginFail: () => {},
  auditLoginSuccess: () => {},
  auditLogout: () => {},
  auditSessionFirstSight: () => {},
}));

const gotrueModule = await import('../auth/gotrue');
const { headlessAuthRouter } = await import('../auth/headless');
const {
  MOBILE_HANDOFF_TTL_MS,
  codeChallengeForVerifier,
  openMobileHandoff,
  sealMobileHandoff,
  verifyMobileHandoffPkce,
} = await import('../auth/mobile-handoff');

const SESSION = {
  access_token: 'sb_at',
  refresh_token: 'sb_rt',
  token_type: 'bearer',
  expires_in: 3600,
  expires_at: 1790000000,
  user: { id: 'u1', email: 'synthetic@example.test' },
};
let seen: Array<{ url: string; method: string; body: unknown }> = [];
let respond: (url: string) => Response = () => Response.json(SESSION);
gotrueModule.__setGoTrueFetch(async (input, init) => {
  const url = input;
  seen.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null });
  return respond(url);
});

function app() {
  const a = new Hono();
  a.route('/v1/auth', headlessAuthRouter);
  return a;
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app().request(`/v1/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7', ...headers },
    body: JSON.stringify(body),
  });

const VERIFIER = 'v'.repeat(43);
const CHALLENGE = codeChallengeForVerifier(VERIFIER);
const STATE = `opaque-state.${CHALLENGE}`;
const freshCode = (overrides: Partial<{ refreshToken: string; userId: string; state: string; codeChallenge: string }> = {}) =>
  sealMobileHandoff({
    refreshToken: 'synthetic-refresh',
    userId: 'u1',
    state: STATE,
    codeChallenge: CHALLENGE,
    ...overrides,
  });

beforeEach(() => {
  claims.clear();
  seen = [];
  respond = () => Response.json(SESSION);
});

describe('mobile handoff code helpers', () => {
  test('the S256 verifier check holds and tampering breaks the sealed code', () => {
    expect(verifyMobileHandoffPkce(VERIFIER, CHALLENGE)).toBe(true);
    expect(verifyMobileHandoffPkce('w'.repeat(43), CHALLENGE)).toBe(false);
    expect(verifyMobileHandoffPkce('short', CHALLENGE)).toBe(false);
    const code = freshCode();
    expect(openMobileHandoff(code)?.refreshToken).toBe('synthetic-refresh');
    expect(openMobileHandoff(`${code.slice(0, -2)}xx`)).toBeNull();
    expect(openMobileHandoff(`${code}.x`)).toBeNull();
    expect(openMobileHandoff(`${code}==`)).toBeNull();
    expect(openMobileHandoff(`x.${code}`)).toBeNull();
    expect(openMobileHandoff('not-a-code')).toBeNull();
  });

  test('a sealed code expires after its short lifetime', () => {
    const now = Date.now();
    const code = sealMobileHandoff(
      { refreshToken: 'synthetic-refresh', userId: 'u1', state: STATE, codeChallenge: CHALLENGE },
      now - MOBILE_HANDOFF_TTL_MS - 1,
    );
    expect(openMobileHandoff(code, now)).toBeNull();
  });
});

describe('POST /v1/auth/mobile-handoff/issue', () => {
  test('a signed-in web session mints a code that names its user, state and PKCE challenge', async () => {
    respond = (url) =>
      url.endsWith('/user') ? Response.json({ id: 'u1', email: 'synthetic@example.test' }) : Response.json(SESSION);
    const res = await post(
      '/mobile-handoff/issue',
      { refresh_token: 'synthetic-refresh', state: STATE },
      { authorization: 'Bearer web-access-token' },
    );
    expect(res.status).toBe(200);
    const { code } = (await res.json()) as { code: string };
    expect(typeof code).toBe('string');
    expect(code).not.toContain('synthetic-refresh');
    expect(code).not.toContain('web-access-token');
    const opened = openMobileHandoff(code);
    expect(opened).toMatchObject({
      refreshToken: 'synthetic-refresh',
      userId: 'u1',
      state: STATE,
      codeChallenge: CHALLENGE,
    });
    expect(seen[0].url).toBe('http://supabase.internal:8000/auth/v1/user');
  });

  test('without a valid session bearer or with a plain state, no code is minted', async () => {
    respond = (url) =>
      url.endsWith('/user') ? Response.json({ error: 'invalid_jwt', error_description: 'bad' }, { status: 401 }) : Response.json(SESSION);
    const noBearer = await post('/mobile-handoff/issue', { refresh_token: 'r', state: STATE });
    expect(noBearer.status).toBe(401);
    const badBearer = await post(
      '/mobile-handoff/issue',
      { refresh_token: 'r', state: STATE },
      { authorization: 'Bearer not-a-session' },
    );
    expect(badBearer.status).toBe(401);

    respond = () => Response.json({ id: 'u1' });
    const plainState = await post(
      '/mobile-handoff/issue',
      { refresh_token: 'r', state: 'plain-state' },
      { authorization: 'Bearer web-access-token' },
    );
    expect(plainState.status).toBe(400);
  });
});

describe('POST /v1/auth/mobile-handoff/exchange', () => {
  test('a malformed or unknown handoff code is refused without touching GoTrue', async () => {
    for (const body of [
      { code: 'not-a-code', code_verifier: VERIFIER, state: STATE },
      { code: 'x', code_verifier: 'short', state: STATE },
      { code: 'x' },
    ]) {
      const res = await post('/mobile-handoff/exchange', body);
      expect(res.status).toBe(400);
    }
    expect(seen).toHaveLength(0);
  });

  test('a valid code and verifier return the session once; the same code cannot be replayed', async () => {
    const code = freshCode();
    const first = await post('/mobile-handoff/exchange', { code, code_verifier: VERIFIER, state: STATE });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      session: { access_token: 'sb_at', refresh_token: 'sb_rt' },
      user: { id: 'u1' },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://supabase.internal:8000/auth/v1/token?grant_type=refresh_token');
    expect(seen[0].body).toEqual({ refresh_token: 'synthetic-refresh' });

    const replay = await post('/mobile-handoff/exchange', { code, code_verifier: VERIFIER, state: STATE });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: 'invalid_grant' });
    expect(seen).toHaveLength(1);
  });

  test('suffixed or padded variants of a valid code are refused without touching GoTrue', async () => {
    const code = freshCode();
    for (const variant of [`${code}.x`, `${code}==`, `x.${code}`]) {
      const res = await post('/mobile-handoff/exchange', { code: variant, code_verifier: VERIFIER, state: STATE });
      expect(res.status).toBe(400);
    }
    expect(seen).toHaveLength(0);
    const valid = await post('/mobile-handoff/exchange', { code, code_verifier: VERIFIER, state: STATE });
    expect(valid.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test('a wrong verifier or state is refused and GoTrue is never called', async () => {
    const code = freshCode();
    const wrongVerifier = await post('/mobile-handoff/exchange', {
      code,
      code_verifier: 'w'.repeat(43),
      state: STATE,
    });
    expect(wrongVerifier.status).toBe(400);
    const wrongState = await post('/mobile-handoff/exchange', {
      code,
      code_verifier: VERIFIER,
      state: `other.${CHALLENGE}`,
    });
    expect(wrongState.status).toBe(400);
    expect(seen).toHaveLength(0);
    // A rejected attempt does not spend the code: the real app can still redeem it.
    const valid = await post('/mobile-handoff/exchange', { code, code_verifier: VERIFIER, state: STATE });
    expect(valid.status).toBe(200);
  });

  test('an expired code is refused', async () => {
    const code = sealMobileHandoff(
      { refreshToken: 'synthetic-refresh', userId: 'u1', state: STATE, codeChallenge: CHALLENGE },
      Date.now() - MOBILE_HANDOFF_TTL_MS - 1,
    );
    const res = await post('/mobile-handoff/exchange', { code, code_verifier: VERIFIER, state: STATE });
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  test('a session rotated for another user is refused', async () => {
    respond = () => Response.json({ ...SESSION, user: { id: 'u2' } });
    const res = await post('/mobile-handoff/exchange', {
      code: freshCode(),
      code_verifier: VERIFIER,
      state: STATE,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_grant' });
  });
});
