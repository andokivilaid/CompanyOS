import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createKortix } from './kortix';

const originalFetch = globalThis.fetch;
const root = '/v1/workspaces/workspace-a/sessions/session-a/workspace-volume';
let calls: string[];
let revision: string;
let refusal: Response | undefined;

beforeEach(() => {
  calls = [];
  revision = 'first';
  refusal = undefined;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    calls.push(url.pathname);
    expect(request.headers.get('authorization')).toBe('Bearer synthetic-token');
    if (url.pathname === '/v1/workspaces/workspace-a/sessions/session-a/drives') {
      return Response.json({ drives: [{ driveId: 'drive-a', mountPath: '/drives/team', subdir: '/Notes' }] });
    }
    if (url.pathname === '/v1/drives/drive-a/files/content') {
      expect(url.searchParams.get('path')).toBe('/Notes/report.txt');
      return new Response('from Drive');
    }
    if (!url.pathname.startsWith(root)) throw new Error(`Unexpected request: ${url.pathname}`);
    if (refusal) return refusal;
    switch (url.pathname.slice(root.length)) {
      case '': return Response.json({ mount: '/workspace', box: 'stopped' });
      case '/files':
        expect(url.searchParams.get('path')).toBe('/workspace');
        return Response.json({ entries: [{ name: 'result.txt', path: '/workspace/result.txt', type: 'file', size: 5, mtime: 1 }] });
      case '/files/content':
        expect(url.searchParams.get('path')).toBe('/workspace/result.txt');
        if (request.headers.get('range')) {
          return new Response('fi', { status: 206, headers: { 'content-range': 'bytes 0-1/5', etag: 'first' } });
        }
        return new Response(revision, { headers: { 'content-type': 'application/octet-stream', etag: revision } });
      case '/files/find':
        return Response.json(url.searchParams.get('pattern') ? [{ path: 'result.txt', lines: 'first', line_number: 1, absolute_offset: 0, submatches: [{ start: 0, end: 5 }] }] : ['result.txt']);
      default: throw new Error(`Unexpected request: ${url.pathname}`);
    }
  }, { preconnect: originalFetch.preconnect });
});
afterEach(() => { globalThis.fetch = originalFetch; });

const client = createKortix({ backendUrl: 'https://test.local/v1', getToken: async () => 'synthetic-token' });
const files = () => client.session('workspace-a', 'session-a').files;

test('session workspace reads only hit the owned volume; a second read sees new bytes', async () => {
  const f = files();
  expect(await f.list('/workspace')).toEqual([
    { name: 'result.txt', path: '/workspace/result.txt', absolute: '/workspace/result.txt', type: 'file', ignored: false },
  ]);
  expect(await f.read('folder/../result.txt')).toMatchObject({ type: 'text', content: 'first' });
  revision = 'edited';
  expect(await (await f.readBlob('/workspace/result.txt')).text()).toBe('edited');
  expect(await f.findFiles('res')).toEqual(['result.txt']);
  expect(await f.findText('first')).toMatchObject([{ path: 'result.txt', line_number: 1 }]);
  expect(calls).toEqual(['files', 'files/content', 'files/content', 'files/find', 'files/find'].map((suffix) => `${root}/${suffix}`));
});

test('raw range metadata and native download credentials come from the right backend', async () => {
  const f = files();
  const response = await f.rawResponse('result.txt', { range: 'bytes=0-1' });
  expect(response.status).toBe(206);
  expect(response.headers.get('content-range')).toBe('bytes 0-1/5');
  expect(response.headers.get('etag')).toBe('first');
  expect(await response.text()).toBe('fi');
  const request = await f.downloadRequest('result.txt');
  expect(new URL(request.url).pathname).toBe(`${root}/files/content`);
  expect(request.headers.authorization).toBe('Bearer synthetic-token');
});

for (const status of [403, 404, 503]) {
  test(`HTTP ${status} is not evidence that the workspace has no volume`, async () => {
    refusal = Response.json({ error: 'unavailable' }, { status });
    await expect(files().list('/workspace')).rejects.toMatchObject({ status });
    expect(calls).toEqual([`${root}/files`]);
  });
}


test('a mounted Drive file never goes to the workspace volume or a daemon', async () => {
  expect(await files().read('/drives/team/report.txt')).toMatchObject({ type: 'text', content: 'from Drive' });
  expect(calls).toEqual(['/v1/workspaces/workspace-a/sessions/session-a/drives', '/v1/drives/drive-a/files/content']);
});
