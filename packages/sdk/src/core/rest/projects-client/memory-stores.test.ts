import { afterEach, expect, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { deleteMemoryStorePage, getMemoryStorePage, listMemoryStore, listMemoryStorePageHistory, saveMemoryStorePage, searchMemoryStore } from './memory';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('scopes each memory operation and carries the expected version on writes', async () => {
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'test-bearer' });
  const calls: unknown[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = await request.text();
    calls.push([request.method, url.pathname + url.search, request.headers.get('authorization'), body ? JSON.parse(body) : null]);
    return Response.json({ entries: [], hits: [], versions: [], ok: true });
  }, { preconnect: originalFetch.preconnect });
  const base = '/workspaces/demo/memory/stores';
  const input = { description: 'Decide what to open', type: 'gotcha', body: 'A durable fact', etag: 'version' } as const;
  await listMemoryStore('demo', 'workspace');
  await getMemoryStorePage('demo', 'agent', 'a-note', 'example.agent');
  await saveMemoryStorePage('demo', 'agent', 'a-note', input, 'example.agent');
  await listMemoryStorePageHistory('demo', 'me', 'a-note');
  await searchMemoryStore('demo', 'all', 'one & two');
  await deleteMemoryStorePage('demo', 'me', 'a-note', undefined, 'version');
  const bearer = 'Bearer test-bearer';
  expect(calls).toEqual([
    ['GET', `${base}/workspace`, bearer, null],
    ['GET', `${base}/agent/pages/a-note?agent=example.agent`, bearer, null],
    ['PUT', `${base}/agent/pages/a-note?agent=example.agent`, bearer, input],
    ['GET', `${base}/me/pages/a-note/history`, bearer, null],
    ['GET', `${base}/all/search?q=one+%26+two`, bearer, null],
    ['DELETE', `${base}/me/pages/a-note?etag=version`, bearer, null],
  ]);
});
