/**
 * `/v1/platform/github-app/oauth/{authorize,callback}` — the GitHub identity
 * proof is bound to the browser that opened it and to a PKCE verifier.
 *
 * authorize keeps the verifier in an HttpOnly, SameSite=Lax cookie scoped to
 * the callback and signs its S256 challenge into the state. callback refuses a
 * browser without that cookie before any call to GitHub, and sends the
 * verifier with the code.
 *
 * `mock.module` is process-global in bun:test, so this file owns its process.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';

// PEM-shaped, assembled at runtime so no armor literal reaches the secret scanner.
const FAKE_ENV_PEM = ['-----BEGIN', ' RSA PRIVATE KEY', '-----env-----'].join('');

process.env.FRONTEND_URL = 'https://dev.kortix.com';

const realAuth = await import('../../middleware/auth');
mock.module('../../middleware/auth', () => ({
  ...realAuth,
  supabaseAuth: async (_c: unknown, next: () => Promise<void>) => next(),
}));

const { githubAppSetupRouter } = await import('./github-app');

const ENV = {
  KORTIX_GITHUB_APP_ID: '1000001',
  KORTIX_GITHUB_APP_PRIVATE_KEY: FAKE_ENV_PEM,
  KORTIX_GITHUB_APP_CLIENT_ID: 'Iv1.synthetic-client',
  KORTIX_GITHUB_APP_CLIENT_SECRET: 'synthetic-client-secret',
  KORTIX_GITHUB_APP_STATE_SECRET: 'state-secret-for-binding-tests',
  API_PUBLIC_URL: 'https://api.example.test',
} as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let tokenRequests: Record<string, unknown>[] = [];

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  tokenRequests = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== 'https://github.com/login/oauth/access_token') throw new Error(`unexpected network call: ${url}`);
    tokenRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ access_token: 'ghu_synthetic' });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of Object.keys(ENV)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

async function authorize() {
  const res = await githubAppSetupRouter.request('/oauth/authorize');
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location') ?? '');
  const cookie = res.headers.get('set-cookie') ?? '';
  const verifier = /^kortix_gh_oauth=([^;]+)/.exec(cookie)?.[1] ?? '';
  return { location, cookie, verifier, state: location.searchParams.get('state') ?? '' };
}

function callback(query: Record<string, string>, cookie?: string) {
  return githubAppSetupRouter.request(`/oauth/callback?${new URLSearchParams(query)}`, {
    headers: cookie ? { cookie } : {},
  });
}

test('authorize sets the verifier cookie on the callback path and sends its S256 challenge', async () => {
  const { location, cookie, verifier, state } = await authorize();
  expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(location.searchParams.get('redirect_uri')).toBe('https://api.example.test/v1/platform/github-app/oauth/callback');
  expect(location.searchParams.get('code_challenge_method')).toBe('S256');
  expect(verifier.length).toBeGreaterThanOrEqual(43);
  expect(location.searchParams.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'));
  expect(state).not.toContain(verifier);
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('Secure');
  expect(cookie).toContain('SameSite=Lax');
  expect(cookie).toContain('Path=/v1/platform/github-app/oauth/callback');
});

test('callback refuses a browser without the cookie, or with another one, before calling GitHub', async () => {
  const { state } = await authorize();
  const other = await authorize();
  for (const cookie of [undefined, `kortix_gh_oauth=${other.verifier}`, 'kortix_gh_oauth=forged']) {
    const res = await callback({ state, code: 'attacker-code' }, cookie);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://dev.kortix.com/auth/github-connect?error=invalid_state');
  }
  expect(tokenRequests).toHaveLength(0);
});

test('callback in the browser that opened authorize redeems the code with the verifier and clears the cookie', async () => {
  const { state, verifier } = await authorize();
  const res = await callback({ state, code: 'real-code' }, `kortix_gh_oauth=${verifier}`);
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe('https://dev.kortix.com/auth/github-connect#github_token=ghu_synthetic');
  expect(tokenRequests).toEqual([
    {
      client_id: 'Iv1.synthetic-client',
      client_secret: 'synthetic-client-secret',
      code: 'real-code',
      redirect_uri: 'https://api.example.test/v1/platform/github-app/oauth/callback',
      code_verifier: verifier,
    },
  ]);
  expect(res.headers.get('set-cookie') ?? '').toMatch(/^kortix_gh_oauth=;.*Max-Age=0/);
});
