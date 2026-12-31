import { afterEach, expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { GET } from './route';
import { KORTIX_SUPABASE_AUTH_COOKIE } from '@/lib/supabase/constants';

const cookie = `${KORTIX_SUPABASE_AUTH_COOKIE}=${encodeURIComponent(JSON.stringify({ access_token: 'synthetic-token', refresh_token: 'never-forward' }))}`;
const DRIVE = '11111111-1111-4111-8111-111111111111';
const ask = (headers: Record<string, string>, { path = '/Project/demos/clip.mp4', driveId = DRIVE } = {}) =>
  GET(new NextRequest(`http://localhost:13000/api/drive-media/x?${new URLSearchParams({ path })}`, { headers }), {
    params: Promise.resolve({ driveId }),
  });

const realFetch = globalThis.fetch;
const env = ['BACKEND_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'] as const;
const realEnv = env.map((name) => process.env[name]);
afterEach(() => {
  globalThis.fetch = realFetch;
  env.forEach((name, i) => { if (realEnv[i] === undefined) delete process.env[name]; else process.env[name] = realEnv[i]; });
});

/** The drive API, which records what reached it. */
function upstream(answer: () => Response): Request[] {
  Object.assign(process.env, { BACKEND_URL: 'http://localhost:13008/v1', SUPABASE_URL: 'http://localhost:54321', SUPABASE_ANON_KEY: 'synthetic-anon' });
  const seen: Request[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return answer();
  }, { preconnect: realFetch.preconnect });
  return seen;
}

test('needs the session cookie, and refuses a cross-site, non-media or malformed request before the drive API', async () => {
  const seen = upstream(() => new Response('never'));
  expect((await ask({})).status).toBe(401);
  expect((await ask({ cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  for (const path of ['/Project/page.html', '/Project/notes.md', '']) expect((await ask({ cookie }, { path })).status).toBe(415);
  for (const driveId of ['..', '../accounts', 'x']) expect((await ask({ cookie }, { driveId })).status).toBe(404);
  expect(seen).toEqual([]);
});

test('forwards the range and nothing else under the caller’s own token', async () => {
  const seen = upstream(() => new Response('2345', { status: 206, headers: {
    'content-range': 'bytes 2-5/10', 'content-length': '4', 'content-type': 'application/octet-stream', etag: '"v1"', 'set-cookie': 'none=exposed',
  } }));
  const response = await ask({ cookie, range: 'bytes=2-5', 'x-kortix-impersonate': 'never-forward' });
  expect(seen[0]?.url).toBe('http://localhost:13008/v1/drives/11111111-1111-4111-8111-111111111111/files/content?path=%2FProject%2Fdemos%2Fclip.mp4');
  expect(seen[0]?.headers.get('range')).toBe('bytes=2-5');
  expect(seen[0]?.headers.get('authorization')).toBe('Bearer synthetic-token');
  expect(seen[0]?.headers.get('cookie')).toBeNull();
  expect(seen[0]?.headers.get('x-kortix-impersonate')).toBeNull();
  expect(response.status).toBe(206);
  expect(Object.fromEntries(['content-range', 'content-length', 'content-type', 'etag', 'cache-control', 'x-content-type-options', 'set-cookie'].map((name) => [name, response.headers.get(name)]))).toEqual({
    'content-range': 'bytes 2-5/10', 'content-length': '4', 'content-type': 'video/mp4', etag: '"v1"', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'set-cookie': null,
  });
  expect(await response.text()).toBe('2345');
});

test('a refusal of the drive API reaches the viewer with its status and its words', async () => {
  for (const status of [401, 403, 404, 416, 503]) {
    upstream(() => Response.json({ message: 'You do not have access to this folder', code: 'list_only' }, { status }));
    const response = await ask({ cookie, range: 'bytes=0-0' });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ message: 'You do not have access to this folder', code: 'list_only' });
  }
});
