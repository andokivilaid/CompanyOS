import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { NextRequest } from 'next/server';

/**
 * What a signed-in callback answers, end to end: the exact redirect and the
 * exact cookies it clears. Only the two transports (the Supabase client and
 * `fetch`) and the runtime config are replaced; the billing, invite, recovery
 * and last-project rules run for real.
 */
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const PROJECT = '/workspaces/319395c1-9c3f-41b4-ac6c-9539a12dbb7c';
const PROJECT_ID = PROJECT.split('/')[2];

type User = { id: string; created_at: string; app_metadata: object; user_metadata: object };
const existingUser: User = { id: USER, created_at: '2020-01-01', app_metadata: {}, user_metadata: {} };
let user: User | null = existingUser;
let accessToken: string | undefined;
const updateUser = mock(async (_args: unknown) => ({ error: null }));
type ExchangeError = { message: string; status?: number };
const exchange = mock(async (_credential: unknown): Promise<{ data: { user: User | null }; error: ExchangeError | null }> => ({ data: { user }, error: null }));
mock.module('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      verifyOtp: exchange,
      exchangeCodeForSession: exchange,
      updateUser,
      getSession: async () => ({ data: { session: accessToken ? { access_token: accessToken } : null } }),
    },
  }),
}));

const ORIGIN = 'http://localhost:13000';
let billingEnabled = true;
mock.module('@/lib/public-env-server', () => ({
  getServerPublicEnv: () => ({ APP_URL: ORIGIN, BACKEND_URL: '', BILLING_ENABLED: billingEnabled }),
}));

const { GET, POST } = await import('./route');
const { AUTH_BOUNCE_COOKIE, LAST_PROJECT_COOKIE } = await import('@kortix/ui/internal/lib/onboarding/landing-destination');
const { ACTIVE_INSTANCE_COOKIE } = await import('@kortix/sdk');

const savedBackendUrl = process.env.BACKEND_URL;
const NO_APP_ACCESS = { plan: { key: 'none' }, tier: { name: 'none' }, credits: { can_run: false } };
const NO_WORKSPACE = { billing_state: 'no_account', has_active_subscription: false };
const realFetch = globalThis.fetch;
const backend = mock(async (_url: string | URL | Request, _init?: RequestInit): Promise<Response> => Response.json(NO_APP_ACCESS));
globalThis.fetch = Object.assign(backend, { preconnect: realFetch.preconnect });
afterAll(() => { globalThis.fetch = realFetch; });
const quiet = [spyOn(console, 'warn'), spyOn(console, 'error')];

beforeEach(() => {
  process.env.BACKEND_URL = 'http://backend.example.test/v1';
  billingEnabled = true;
  user = existingUser;
  accessToken = 'synthetic-token';
  updateUser.mockReset().mockImplementation(async () => ({ error: null }));
  exchange.mockClear();
  backend.mockReset().mockImplementation(async () => Response.json(NO_APP_ACCESS));
  for (const log of quiet) log.mockReset();
});
afterEach(() => {
  if (savedBackendUrl === undefined) delete process.env.BACKEND_URL;
  else process.env.BACKEND_URL = savedBackendUrl;
});

const get = (query: string, headers: Record<string, string> = {}) =>
  GET(new NextRequest(`${ORIGIN}/auth/callback?code=synthetic&${query}`, { headers }));
const post = (fields: string, headers: Record<string, string> = {}) =>
  POST(new NextRequest(`${ORIGIN}/auth/callback`, {
    method: 'POST',
    body: new URLSearchParams(fields),
    headers: { ...headers, origin: ORIGIN, host: 'localhost:13000', 'content-type': 'application/x-www-form-urlencoded' },
  }));
const landing = (response: Response) => response.headers.get('location')?.replace(ORIGIN, '');
const LOGIN = 'auth_event=login&auth_method=email';
const cleared = (name: string) => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=lax`;
const SPENT = [cleared(AUTH_BOUNCE_COOKIE), cleared(ACTIVE_INSTANCE_COOKIE)];

test('an account with no app access lands on billing, asked once with its own token', async () => {
  const response = await get(`returnUrl=${PROJECT}`);
  expect(landing(response)).toBe(`/settings/billing?${LOGIN}`);
  expect(response.headers.getSetCookie()).toEqual(SPENT);
  expect(backend).toHaveBeenCalledTimes(1);
  const [url, init] = backend.mock.calls[0];
  expect(url).toBe('http://backend.example.test/v1/billing/account-state');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-token');
});

test('a person with no workspace lands on the chooser', async () => {
  backend.mockImplementation(async () => Response.json(NO_WORKSPACE));
  expect(landing(await get(`returnUrl=${PROJECT}`))).toBe(`/workspaces?${LOGIN}`);
});

for (const [name, arrange] of [
  ['billing is off', () => { billingEnabled = false; }],
  ['no backend is configured', () => { delete process.env.BACKEND_URL; }],
  ['the session has no access token', () => { accessToken = undefined; }],
] as const) {
  test(`the return URL stands and no backend is asked when ${name}`, async () => {
    arrange();
    expect(landing(await get(`returnUrl=${PROJECT}`))).toBe(`${PROJECT}?${LOGIN}`);
    expect(backend).not.toHaveBeenCalled();
  });
}

for (const [name, answer] of [
  ['answers 503', async () => new Response('', { status: 503 })],
  ['is unreachable', async () => { throw new TypeError('synthetic network failure'); }],
  ['answers a body that is not JSON', async () => new Response('<html>')],
  ['answers a plan key that cannot be read', async () => Response.json({ plan: { key: { toString: null } } })],
] as const) {
  test(`the return URL stands when the backend ${name}`, async () => {
    backend.mockImplementation(answer);
    const response = await get(`returnUrl=${PROJECT}`);
    expect(landing(response)).toBe(`${PROJECT}?${LOGIN}`);
    expect(response.headers.getSetCookie()).toEqual(SPENT);
    expect(backend).toHaveBeenCalledTimes(1);
  });
}

test('an invite and a recovery link never ask billing', async () => {
  const bounce = { cookie: `${AUTH_BOUNCE_COOKIE}=${OTHER_USER}:ignored` };
  expect(landing(await get('returnUrl=/invites/synthetic', bounce))).toBe(`/invites/synthetic?${LOGIN}`);
  const recovery = await post(`token_hash=synthetic&type=recovery&returnUrl=${PROJECT}`, { ...bounce, 'user-agent': 'KortixDesktop/1' });
  expect(recovery.status).toBe(303);
  expect(landing(recovery)).toBe(`/auth/reset-password?verified=1&${LOGIN}`);
  expect(recovery.headers.getSetCookie()).toEqual(SPENT);
  expect(backend).not.toHaveBeenCalled();
});

test('a saved referral code clears its cookie, and a failed save keeps it for the next sign-in', async () => {
  const referral = { cookie: 'pending-referral-code=synthetic-ref' };
  const saved = await get('returnUrl=/invites/synthetic', referral);
  expect(updateUser.mock.calls).toEqual([[{ data: { referral_code: 'synthetic-ref' } }]]);
  expect(saved.headers.getSetCookie()).toEqual([...SPENT, cleared('pending-referral-code')]);

  updateUser.mockImplementation(async () => { throw new Error('synthetic referral failure'); });
  const failed = await get('returnUrl=/invites/synthetic', referral);
  expect(landing(failed)).toBe(`/invites/synthetic?${LOGIN}`);
  expect(failed.headers.getSetCookie()).toEqual(SPENT);
});

test('a failed terms stamp does not stop the sign-in', async () => {
  updateUser.mockImplementation(async () => { throw new Error('synthetic metadata failure'); });
  expect(landing(await get('returnUrl=/invites/synthetic&terms_accepted=true'))).toBe(`/invites/synthetic?${LOGIN}`);
  expect(updateUser).toHaveBeenCalledTimes(1);
});

test('the landing door opens the last project of this user only', async () => {
  backend.mockImplementation(async () => Response.json({ plan: { key: 'free' } }));
  const last = (owner: string) => ({ cookie: `${LAST_PROJECT_COOKIE}=${owner}:${PROJECT_ID}` });
  expect(landing(await get('', last(USER)))).toBe(`${PROJECT}?${LOGIN}`);
  expect(landing(await get('', last(OTHER_USER)))).toBe(`/workspaces/start?${LOGIN}`);
  expect(landing(await get('', { ...last(USER), 'user-agent': 'KortixDesktop/1' }))).toBe(`${PROJECT.replace('workspaces', 'projects')}?${LOGIN}`);
});

test('an exchange that names no user keeps the return URL and clears the cookies', async () => {
  user = null;
  const response = await get(`returnUrl=${PROJECT}`, { cookie: 'pending-referral-code=synthetic-ref', 'user-agent': 'KortixDesktop/1' });
  expect(landing(response)).toBe(`${PROJECT.replace('workspaces', 'projects')}?${LOGIN}`);
  expect(response.headers.getSetCookie()).toEqual(SPENT);
  expect(updateUser).not.toHaveBeenCalled();
  expect(backend).not.toHaveBeenCalled();
});

test('no credential opens the sign-in page, and a thrown exchange reports an unexpected error', async () => {
  const none = await GET(new NextRequest(`${ORIGIN}/auth/callback?returnUrl=${PROJECT}`));
  expect([none.status, landing(none), none.headers.getSetCookie()]).toEqual([307, '/auth', []]);
  expect(exchange).not.toHaveBeenCalled();
  exchange.mockImplementationOnce(async () => { throw new Error('synthetic exchange failure'); });
  const thrown = await get(`returnUrl=${PROJECT}`);
  expect([landing(thrown), thrown.headers.getSetCookie()]).toEqual(['/auth?error=unexpected_error', []]);
});

test("somebody else's bounce is demoted to the door, also when billing keeps the destination", async () => {
  backend.mockImplementation(async () => Response.json({ plan: { key: 'free' } }));
  const response = await get(`returnUrl=${PROJECT}`, { cookie: `${AUTH_BOUNCE_COOKIE}=${OTHER_USER}:ignored` });
  expect(landing(response)).toBe(`/workspaces/start?${LOGIN}`);
  expect(backend).toHaveBeenCalledTimes(1);
});

const RESEND = `/auth?expired=true&returnUrl=${encodeURIComponent(PROJECT)}`;
for (const [name, error, target] of [
  ['only its message says expired', { message: 'Link has Expired' }, RESEND],
  ['only its message says invalid', { message: 'Invalid link' }, RESEND],
  ['its status is 400', { message: 'synthetic', status: 400 }, RESEND],
  ['it is any other failure', { message: "synthetic & 'odd' failure", status: 500 }, '/auth?error=synthetic%20%26%20%27odd%27%20failure'],
] as const) {
  test(`a failed exchange redirects by its error when ${name}`, async () => {
    exchange.mockImplementationOnce(async () => ({ data: { user: null }, error }));
    expect(landing(await get(`returnUrl=${PROJECT}`))).toBe(target);
  });
}

test('a provider error opens the resend form when only its description says expired', async () => {
  const response = await GET(new NextRequest(`${ORIGIN}/auth/callback?error=access_denied&error_description=Email+link+has+expired&returnUrl=${PROJECT}`));
  expect(landing(response)).toBe(RESEND);
});
