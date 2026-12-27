import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import {
  deleteWorkspaceVolumeFile,
  getWorkspaceVolume,
  listWorkspaceVolumeFiles,
  makeWorkspaceVolumeFolder,
  moveWorkspaceVolumeFile,
  readWorkspaceVolumeFile,
  WORKSPACE_VOLUME_MOUNTED_CODE,
  writeWorkspaceVolumeFile,
} from './workspace-volume';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
let calls: Call[] = [];
let next: { status: number; body: BodyInit; headers?: Record<string, string> } = { status: 200, body: '{}' };
const respond = (status: number, body: unknown, headers?: Record<string, string>) =>
  (next = { status, body: typeof body === 'string' ? body : JSON.stringify(body), ...(headers ? { headers } : {}) });

const fakeFetch = async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => (headers[k] = v));
  calls.push({ url: String(input), method: init.method ?? 'GET', headers, body: init.body });
  return new Response(next.body, { status: next.status, headers: next.headers });
};
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(fakeFetch, { preconnect: fetch.preconnect }));
beforeEach(() => {
  calls = [];
  respond(200, {});
});
afterAll(() => fetchSpy.mockRestore());

configureKortix({ backendUrl: 'http://test.local/v1', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;
const P = '11111111-2222-4333-8444-555555555555';
const S = '66666666-7777-4888-9999-000000000000';
const base = `http://test.local/v1/workspaces/${P}/sessions/${S}/workspace-volume`;

test('reads the volume identity and lists a folder by its box path, with the bearer token', async () => {
  respond(200, { name: `kws-${S}`, region: null, mount: '/workspace', box: 'stopped', writable: true });
  const volume = await getWorkspaceVolume(P, S);
  expect(last().url).toBe(base);
  expect(last().headers.authorization).toBe('Bearer tok');
  expect(volume).toEqual({ name: `kws-${S}`, region: null, mount: '/workspace', box: 'stopped', writable: true });

  respond(200, { entries: [{ name: 'a b', path: '/workspace/a b', type: 'directory', size: 0, mtime: 1 }] });
  const entries = await listWorkspaceVolumeFiles(P, S, '/workspace/a b');
  expect(last().url).toBe(`${base}/files?path=%2Fworkspace%2Fa+b`);
  expect(entries).toEqual([{ name: 'a b', path: '/workspace/a b', type: 'directory', size: 0, mtime: 1 }]);
});

test('reads bytes and writes bytes with overwrite and If-Match', async () => {
  respond(200, 'hello', { etag: '"v1"' });
  const read = await readWorkspaceVolumeFile(P, S, '/workspace/x.txt');
  expect([await read.blob.text(), read.version]).toEqual(['hello', '"v1"']);
  expect(last().url).toBe(`${base}/files/content?path=%2Fworkspace%2Fx.txt`);

  respond(200, { path: '/workspace/x.txt', size: 3, version: 'v2' });
  const written = await writeWorkspaceVolumeFile(P, S, '/workspace/x.txt', new Blob(['abc'], { type: 'image/png' }), { overwrite: false, ifMatch: 'v1' });
  expect(written).toEqual({ path: '/workspace/x.txt', size: 3, version: 'v2' });
  expect(last().method).toBe('PUT');
  expect(last().url).toBe(`${base}/files/content?path=%2Fworkspace%2Fx.txt&overwrite=false`);
  expect(last().headers['if-match']).toBe('v1');
  expect(last().headers['content-type']).toBe('image/png');
  expect(new TextDecoder().decode(last().body as Uint8Array)).toBe('abc');
});

test('mkdir, move and delete send the box paths', async () => {
  await makeWorkspaceVolumeFolder(P, S, '/workspace/d');
  expect([last().method, last().url, last().body]).toEqual(['POST', `${base}/files/mkdir`, JSON.stringify({ path: '/workspace/d' })]);
  await moveWorkspaceVolumeFile(P, S, '/workspace/a', '/workspace/b');
  expect([last().method, last().url, last().body]).toEqual(['POST', `${base}/files/move`, JSON.stringify({ from: '/workspace/a', to: '/workspace/b' })]);
  await deleteWorkspaceVolumeFile(P, S, '/workspace/d');
  expect([last().method, last().url]).toEqual(['DELETE', `${base}/files?path=%2Fworkspace%2Fd&recursive=true`]);
});

test('a refusal throws an ApiError with the status, the sentence and the code', async () => {
  respond(409, { error: 'This session’s computer has its workspace open.', code: WORKSPACE_VOLUME_MOUNTED_CODE });
  const err = await makeWorkspaceVolumeFolder(P, S, '/workspace/d').catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect([(err as ApiError).status, (err as ApiError).code, (err as ApiError).message]).toEqual([409, 'workspace_volume_mounted', 'This session’s computer has its workspace open.']);

  respond(404, 'not json');
  const missing = await getWorkspaceVolume(P, S).catch((e: unknown) => e);
  expect([(missing as ApiError).status, (missing as ApiError).message]).toEqual([404, 'Workspace volume request failed (404)']);
});
