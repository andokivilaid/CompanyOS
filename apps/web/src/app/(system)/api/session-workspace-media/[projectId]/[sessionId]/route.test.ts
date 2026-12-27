import { expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { GET } from './route';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';

const scope = {
  projectId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
};
const params = Promise.resolve(scope);
const route = 'http://localhost:13000/api/session-workspace-media/' + Object.values(scope).join('/') + '?path=%2Fworkspace%2Fclip.mp4';
const cookie = `${KORTIX_SUPABASE_AUTH_COOKIE}=${encodeURIComponent(JSON.stringify({ access_token: 'synthetic-token', refresh_token: 'never-forward' }))}`;

test('requires a session cookie and refuses cross-site or non-media requests', async () => {
  expect((await GET(new NextRequest(route), { params })).status).toBe(401);
  expect((await GET(new NextRequest(route, { headers: { cookie, 'sec-fetch-site': 'cross-site' } }), { params })).status).toBe(403);
  for (const path of ['/workspace/page.html', '/tmp/clip.mp4', '/workspace/../tmp/clip.mp4']) {
    const url = new URL(route);
    url.searchParams.set('path', path);
    expect((await GET(new NextRequest(url, { headers: { cookie } }), { params })).status).toBe(404);
  }
});

test('forwards only Range and the cookie access token to volume storage; preserves 206, 416 and storage errors', async () => {
  const previous = globalThis.fetch;
  const env = ['BACKEND_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'] as const;
  const previousEnv = env.map((name) => process.env[name]);
  Object.assign(process.env, { BACKEND_URL: 'http://localhost:13008/v1', SUPABASE_URL: 'http://localhost:54321', SUPABASE_ANON_KEY: 'synthetic-anon' });
  let status = 206;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`http://localhost:13008/v1/workspaces/${scope.projectId}/sessions/${scope.sessionId}/workspace-volume/files/content?path=%2Fworkspace%2Fclip.mp4`);
    expect(request.headers.get('range')).toBe('bytes=2-5');
    expect(request.headers.get('authorization')).toBe('Bearer synthetic-token');
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('x-kortix-impersonate')).toBeNull();
    return new Response(status === 206 ? '2345' : null, { status, headers: status === 206 ? new Headers({
      'content-range': 'bytes 2-5/10', 'content-length': '4', 'content-type': 'application/octet-stream', 'etag': '"version-1"', 'set-cookie': 'none=exposed',
    }) : undefined });
  }, { preconnect: previous.preconnect });
  try {
    const request = new NextRequest(route, { headers: { cookie, range: 'bytes=2-5', 'x-kortix-impersonate': 'never-forward' } });
    const response = await GET(request, { params });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(response.headers.get('content-length')).toBe('4');
    expect(response.headers.get('etag')).toBe('"version-1"');
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await response.text()).toBe('2345');
    for (const error of [401, 403, 404, 416, 503]) {
      status = error;
      expect((await GET(request, { params })).status).toBe(error);
    }
  } finally {
    globalThis.fetch = previous;
    env.forEach((name, i) => { if (previousEnv[i] === undefined) delete process.env[name]; else process.env[name] = previousEnv[i]; });
  }
});
