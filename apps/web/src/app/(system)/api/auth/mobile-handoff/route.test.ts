import { beforeEach, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';

mock.module('server-only', () => ({}));
type SessionResult = { data: { session: { access_token: string; refresh_token: string } | null } };
const getSession = mock(async (): Promise<SessionResult> => ({
  data: { session: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' } },
}));
mock.module('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession } }) }));
const createMobileHandoffUrl = mock(async (input: { origin: string; state: string }) =>
  `https://kortix.com/auth/callback?mobile_callback=1&state=${encodeURIComponent(input.state)}&handoff_code=sealed-code`,
);
mock.module('@/lib/auth/mobile-handoff-server', () => ({ createMobileHandoffUrl }));

const { GET } = await import('./route');
const STATE = `opaque.${'A'.repeat(43)}`;
const request = (query: string, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost:13000/api/auth/mobile-handoff${query}`, { headers });

beforeEach(() => {
  getSession.mockClear();
  createMobileHandoffUrl.mockClear();
  getSession.mockImplementation(async () => ({
    data: { session: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' } },
  }));
});

test('a non-document fetch is refused without reading the session', async () => {
  const res = await GET(request(`?state=${encodeURIComponent(STATE)}`, { 'sec-fetch-dest': 'empty' }));
  expect(res.status).toBe(403);
  expect(getSession).not.toHaveBeenCalled();
});

test('a missing state goes back to /auth with an error', async () => {
  const res = await GET(request(''));
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get('location')!);
  expect(location.pathname).toBe('/auth');
  expect(location.searchParams.get('error')).toBe('invalid_mobile_callback');
});

test('no session answers no_session; a session redirects to the one-time-code handoff URL', async () => {
  getSession.mockImplementationOnce(async () => ({ data: { session: null } }));
  const none = await GET(request(`?state=${encodeURIComponent(STATE)}`, { 'sec-fetch-dest': 'document' }));
  expect(new URL(none.headers.get('location')!).searchParams.get('error')).toBe('no_session');

  const res = await GET(request(`?state=${encodeURIComponent(STATE)}`, { 'sec-fetch-dest': 'document' }));
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get('location')!);
  expect(location.searchParams.get('handoff_code')).toBe('sealed-code');
  expect(location.searchParams.has('access_token')).toBe(false);
  expect(location.searchParams.has('refresh_token')).toBe(false);
  expect(createMobileHandoffUrl).toHaveBeenCalledWith({
    origin: 'http://localhost:13000',
    state: STATE,
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
    forwardedFor: null,
  });
});

test('the visitor IP headers are forwarded to the issue call', async () => {
  const res = await GET(request(`?state=${encodeURIComponent(STATE)}`, {
    'sec-fetch-dest': 'document',
    'x-forwarded-for': '203.0.113.7, 10.0.0.1',
  }));
  expect(res.status).toBe(303);
  expect(createMobileHandoffUrl).toHaveBeenCalledWith(expect.objectContaining({
    forwardedFor: '203.0.113.7, 10.0.0.1',
  }));
});
