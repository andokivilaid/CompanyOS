import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

mock.module('server-only', () => ({}));
mock.module('@/lib/public-env-server', () => ({
  getServerPublicEnv: () => ({ BACKEND_URL: 'https://api.example.test/v1' }),
}));

const { createMobileHandoffUrl, issueMobileHandoffCode } = await import('./mobile-handoff-server');

const STATE = `opaque-state.${'A'.repeat(43)}`;
let calls: Array<{ url: string; init?: RequestInit }> = [];
let respond: () => Response = () => Response.json({ code: 'sealed-handoff-code' });
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  respond = () => Response.json({ code: 'sealed-handoff-code' });
  delete process.env.BACKEND_URL;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond();
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('issue sends the refresh token server-to-server and returns the API code', async () => {
  const code = await issueMobileHandoffCode({
    state: STATE,
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
  });
  expect(code).toBe('sealed-handoff-code');
  expect(calls[0].url).toBe('https://api.example.test/v1/auth/mobile-handoff/issue');
  expect(new Headers(calls[0].init?.headers).get('authorization')).toBe('Bearer synthetic-access');
  expect(JSON.parse(String(calls[0].init?.body))).toEqual({
    refresh_token: 'synthetic-refresh',
    state: STATE,
  });
});

test('the visitor IP is forwarded to the API issue call when known', async () => {
  await issueMobileHandoffCode({
    state: STATE,
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
    forwardedFor: '203.0.113.7, 10.0.0.1',
  });
  expect(new Headers(calls[0].init?.headers).get('x-forwarded-for')).toBe('203.0.113.7, 10.0.0.1');
});

test('no x-forwarded-for header is sent when the caller has no visitor IP', async () => {
  await issueMobileHandoffCode({
    state: STATE,
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
  });
  expect(new Headers(calls[0].init?.headers).has('x-forwarded-for')).toBe(false);
});

test('the public handoff URL carries only the one-time code and state, never session tokens', async () => {
  const url = await createMobileHandoffUrl({
    origin: 'https://kortix.com',
    state: STATE,
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
  });
  const parsed = new URL(url!);
  expect(parsed.origin).toBe('https://kortix.com');
  expect(parsed.pathname).toBe('/auth/callback');
  expect(parsed.searchParams.get('mobile_callback')).toBe('1');
  expect(parsed.searchParams.get('state')).toBe(STATE);
  expect(parsed.searchParams.get('handoff_code')).toBe('sealed-handoff-code');
  expect(url).not.toContain('synthetic-access');
  expect(url).not.toContain('synthetic-refresh');
  expect(parsed.searchParams.has('access_token')).toBe(false);
  expect(parsed.searchParams.has('refresh_token')).toBe(false);
});

test('a state without a PKCE challenge or a failed API call issues nothing', async () => {
  expect(
    await issueMobileHandoffCode({ state: 'plain-state', accessToken: 'a', refreshToken: 'r' }),
  ).toBeNull();
  expect(calls).toHaveLength(0);
  respond = () => Response.json({ error: 'invalid_token' }, { status: 401 });
  expect(
    await issueMobileHandoffCode({ state: STATE, accessToken: 'a', refreshToken: 'r' }),
  ).toBeNull();
  expect(
    await createMobileHandoffUrl({
      origin: 'https://kortix.com',
      state: STATE,
      accessToken: 'a',
      refreshToken: 'r',
    }),
  ).toBeNull();
});
