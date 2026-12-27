import { expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { GET } from './route';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';

const scope = {
  projectId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  attachmentId: '33333333-3333-4333-8333-333333333333',
};
const params = Promise.resolve(scope);
const route = 'http://localhost:13000/api/session-attachment-media/' + Object.values(scope).join('/');
const cookie = `${KORTIX_SUPABASE_AUTH_COOKIE}=${encodeURIComponent(JSON.stringify({ access_token: 'synthetic-token', refresh_token: 'never-forward' }))}`;

test('requires a session cookie and refuses cross-site media requests', async () => {
  expect((await GET(new NextRequest(route), { params })).status).toBe(401);
  expect((await GET(new NextRequest(route, { headers: { cookie, 'sec-fetch-site': 'cross-site' } }), { params })).status).toBe(403);
});

test('forwards only Range and the cookie access token; preserves 206 and real invalid-session 401', async () => {
  const previous = globalThis.fetch;
  const env = ['BACKEND_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'] as const;
  const previousEnv = env.map((name) => process.env[name]);
  Object.assign(process.env, { BACKEND_URL: 'http://localhost:13008/v1', SUPABASE_URL: 'http://localhost:54321', SUPABASE_ANON_KEY: 'synthetic-anon' });
  let status = 206;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`http://localhost:13008/v1/workspaces/${scope.projectId}/sessions/${scope.sessionId}/attachments/${scope.attachmentId}?media=1`);
    expect(request.headers.get('range')).toBe('bytes=2-5');
    expect(request.headers.get('authorization')).toBe('Bearer synthetic-token');
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('x-kortix-impersonate')).toBeNull();
    return new Response(status === 206 ? '2345' : null, { status, headers: status === 206 ? new Headers({
      'content-range': 'bytes 2-5/10', 'content-length': '4', 'content-type': 'video/mp4', 'set-cookie': 'none=exposed',
    }) : undefined });
  }, { preconnect: previous.preconnect });
  try {
    const request = new NextRequest(route, { headers: { cookie, range: 'bytes=2-5', 'x-kortix-impersonate': 'never-forward' } });
    const response = await GET(request, { params });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(response.headers.get('content-length')).toBe('4');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.text()).toBe('2345');
    status = 401;
    expect((await GET(request, { params })).status).toBe(401);
  } finally {
    globalThis.fetch = previous;
    env.forEach((name, i) => { if (previousEnv[i] === undefined) delete process.env[name]; else process.env[name] = previousEnv[i]; });
  }
});
