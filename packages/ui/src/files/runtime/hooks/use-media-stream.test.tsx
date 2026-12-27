/**
 * File-preview delivery of the live sandbox (KRTX-5752).
 *
 * A video or audio preview used to download the whole file as a Blob before
 * its first frame, the Files viewer pulled it a second time as base64 text,
 * and every `file.edited` refetch started another whole read while the one it
 * superseded kept downloading. These tests hold the contract: the chat card
 * and the Files preview of one video play the daemon's range stream with one
 * cookie mint and no Blob or text read, also when opened again; a refresh
 * reloads the player only when the bytes changed; a missing file or a failed
 * stream falls back to the Blob read; and a superseded Blob read is aborted.
 */
import { configureKortix } from '@kortix/sdk';
import { binaryBlobKeys } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { type ReactNode, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { UiProvider } from '../../../providers/ui-provider';
import type { FileSource, MediaStreamResult } from '../../viewer/file-source';
import type { LastSaves } from '../../viewer/use-file-content-state';

const blobReads: string[] = [];
const blobSignals: Array<AbortSignal | undefined> = [];
const textReads: string[] = [];
let parkBlobReads = false;

mock.module('../../../internal/files/runtime-files', () => ({
  readFile: async (path: string) => {
    textReads.push(path);
    return { type: 'binary' as const, content: 'AA==', encoding: 'base64' };
  },
  readFileAsBlob: (path: string, _baseUrl?: string, signal?: AbortSignal) => {
    blobReads.push(path);
    blobSignals.push(signal);
    if (!parkBlobReads) return Promise.resolve(new Blob([new Uint8Array([1])], { type: 'video/mp4' }));
    return new Promise<Blob>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  },
}));
mock.module('./use-server-health', () => ({
  useServerHealth: () => ({ parked: false }),
  useCurrentProject: () => ({}),
}));

const { useMediaStream, useStoredMediaStream } = await import('./use-media-stream');
const { useBinaryBlob } = await import('./use-binary-blob');
const { useFileContent } = await import('./use-file-content');
const { FileSourceProvider } = await import('../../viewer/file-source');
const { useFileContentState } = await import('../../viewer/use-file-content-state');
const { setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
const { SessionIdsProvider } = await import('../../../providers/session-ids');
const { filesScopeKey } = await import('./use-files-scope');

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER = 'http://api.test/v1/p/sbx-1/8000';
const VIDEO = '/workspace/clips/stage test.mp4';
const RAW = `${SERVER}/file/raw?path=clips%2Fstage%20test.mp4`;
const MODIFIED = 'Sun, 13 Dec 2026 03:17:00 GMT';
const stream = (modified = MODIFIED) => `${RAW}&v=${encodeURIComponent(`41814289 ${modified}`)}`;
const STREAM = stream();

/** The live workspace's hooks, as `workspaceFileSource` wires them. */
const liveSource: FileSource = {
  id: 'live-test',
  useFileContent,
  useBinaryBlob,
  useMediaStream,
  download: async () => undefined,
  upload: async () => undefined,
};

let queryClient: QueryClient;
let cookieMints: string[] = [];
let revisionReads = 0;
let modified = MODIFIED;
let videoGone = false;
let boxWaking = false;
const roots: ReactTestRenderer[] = [];
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;

beforeEach(() => {
  blobReads.length = 0;
  blobSignals.length = 0;
  textReads.length = 0;
  parkBlobReads = false;
  cookieMints = [];
  revisionReads = 0;
  modified = MODIFIED;
  videoGone = false;
  boxWaking = false;
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', sandboxId: 'sbx-1' });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  win = new Window();
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    fetch: mock(async (input: unknown, init: RequestInit = {}) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      // A session that keeps /workspace on its computer (the legacy runtime read).
      if (request.url.endsWith('/workspaces/p1/sessions/s1/workspace-volume'))
        return Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
      if (request.method === 'HEAD') {
        revisionReads++;
        if (videoGone) return new Response(null, { status: 404 });
        if (boxWaking) return new Response(null, { status: 503 });
        return new Response(null, { status: 200, headers: { 'content-length': '41814289', 'last-modified': modified } });
      }
      cookieMints.push(`${request.method} ${request.url}`);
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  };
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  queryClient.clear();
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  saved.clear();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function mount(node: ReactNode) {
  let root: ReactTestRenderer | undefined;
  await act(async () => {
    root = create(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
  roots.push(root!);
  await settle();
  return root!;
}

let inline: MediaStreamResult | undefined;
const seeInline = (state: MediaStreamResult) => { inline = state; };
function InlineCard({ path, onState = seeInline }: { path: string | null; onState?: (state: MediaStreamResult) => void }) {
  onState(useMediaStream(path));
  return null;
}

type FilesState = ReturnType<typeof useFileContentState>;
let files: FilesState | undefined;
const seeFiles = (state: FilesState) => { files = state; };
function FilesPreview({ path, onState = seeFiles }: { path: string; onState?: (state: FilesState) => void }) {
  onState(useFileContentState({ filePath: path, readOnly: true, markdownPreview: false, lastSaves: useState<LastSaves>(new Map()) }));
  return null;
}

function both() {
  return (
    <FileSourceProvider value={liveSource}>
      <InlineCard path={VIDEO} />
      <FilesPreview path={VIDEO} />
    </FileSourceProvider>
  );
}

test('the chat card and the Files preview of one video play one range stream, with no Blob or text read', async () => {
  const first = await mount(both());
  expect(inline?.url).toBe(STREAM);
  expect(files?.blobUrl).toBe(STREAM);
  expect(files?.isContentReady).toBe(true);
  expect(files?.isNotFound).toBe(false);
  expect(blobReads).toEqual([]);
  expect(textReads).toEqual([]);
  expect(cookieMints).toEqual(['POST http://api.test/v1/p/auth']);

  // Opened again: the minted cookie is reused, and still nothing reads the file.
  await act(async () => first.unmount());
  roots.splice(roots.indexOf(first), 1);
  await mount(both());
  expect(files?.blobUrl).toBe(STREAM);
  expect(blobReads).toEqual([]);
  expect(textReads).toEqual([]);
  expect(cookieMints).toHaveLength(1);
});

test('a refresh reloads the player only when the bytes changed', async () => {
  await mount(both());
  expect(files?.blobUrl).toBe(STREAM);
  const reads = revisionReads;
  // The viewer's Refresh (one file) and file.edited (every open file) invalidate under the Blob key.
  await act(async () => { await queryClient.invalidateQueries({ queryKey: binaryBlobKeys.file(SERVER, VIDEO) }); });
  await settle();
  expect(revisionReads).toBeGreaterThan(reads);
  expect(files?.blobUrl).toBe(STREAM);
  expect(inline?.url).toBe(STREAM);

  modified = 'Sun, 13 Dec 2026 04:02:11 GMT';
  await act(async () => { await queryClient.invalidateQueries({ queryKey: binaryBlobKeys.all, type: 'active' }); });
  await settle();
  expect(files?.blobUrl).toBe(stream(modified));
  expect(inline?.url).toBe(stream(modified));
  expect(blobReads).toEqual([]);
});

test('on a session page, the viewer’s Refresh under the session’s file scope re-reads the stream revision', async () => {
  const undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  try {
    await mount(
      <SessionIdsProvider projectId="p1" sessionId="s1">
        {both()}
      </SessionIdsProvider>,
    );
    expect(files?.blobUrl).toBe(STREAM);
    const readsBefore = [...blobReads];
    modified = 'Sun, 13 Dec 2026 04:02:11 GMT';
    // `useFileRefresh` and the save path key the file by the session, not the runtime URL.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: binaryBlobKeys.file(filesScopeKey(SERVER, 'p1/s1'), VIDEO) });
    });
    await settle();
    expect(files?.blobUrl).toBe(stream(modified));
    expect(inline?.url).toBe(stream(modified));
    expect(blobReads).toEqual(readsBefore);
  } finally {
    undo();
  }
});

test('a refresh that finds the file gone ends the stream, as a Blob refetch surfaced it', async () => {
  await mount(both());
  expect(files?.blobUrl).toBe(STREAM);
  videoGone = true;
  await act(async () => { await queryClient.invalidateQueries({ queryKey: binaryBlobKeys.file(SERVER, VIDEO) }); });
  await settle();
  expect(inline).toMatchObject({ active: false, url: null });
  expect(files?.onMediaError).toBeUndefined();
  expect(blobReads).toEqual([VIDEO]);
});

test('a computer still waking keeps the preview pending, then streams once it answers', async () => {
  boxWaking = true;
  await mount(both());
  expect(inline).toMatchObject({ active: true, url: null });
  expect(files?.isContentReady).toBe(false);
  boxWaking = false;
  await act(async () => { await queryClient.refetchQueries({ queryKey: binaryBlobKeys.file(SERVER, VIDEO) }); });
  await settle();
  expect(inline?.url).toBe(STREAM);
  expect(files?.blobUrl).toBe(STREAM);
  expect(blobReads).toEqual([]);
});

test('a missing video falls back to the Blob read before any player request', async () => {
  videoGone = true;
  await mount(both());
  expect(inline).toMatchObject({ active: false, url: null });
  expect(files?.onMediaError).toBeUndefined();
  // One shared Blob query: the card and the viewer read the file once.
  expect(blobReads).toEqual([VIDEO]);
});

test('a failed stream falls back to the Blob read, which then owns the error state', async () => {
  await mount(both());
  expect(files?.onMediaError).toBeFunction();
  await act(async () => files?.onMediaError?.());
  await settle();
  expect(blobReads).toEqual([VIDEO]);
  expect(files?.blobUrl).toStartWith('blob:');
  // A Blob failure is the viewer's own error, never another fallback.
  expect(files?.onMediaError).toBeUndefined();
  // The chat card's stream is its own: it still plays.
  expect(inline?.url).toBe(STREAM);
});

test('a stored copy, a drive file and an unbound computer never stream', async () => {
  for (const path of [
    'kortix-attachment://00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002/00000000-0000-4000-8000-000000000003',
    '/drives/me/clip.mp4',
    null,
  ]) {
    await mount(<InlineCard path={path} />);
    expect(inline).toMatchObject({ active: false, url: null });
  }
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: true });
  await mount(<InlineCard path={VIDEO} />);
  expect(inline).toMatchObject({ active: false, url: null });
  expect(cookieMints).toEqual([]);
});

test('a refetch aborts the Blob read it supersedes, so repeated invalidations do not pile up downloads', async () => {
  function Doc() {
    useBinaryBlob('/workspace/report.docx');
    return null;
  }
  await mount(<Doc />);
  expect(blobReads).toHaveLength(1);
  parkBlobReads = true;
  for (let i = 0; i < 2; i++) {
    // Not awaited: the parked read never settles on its own.
    await act(async () => {
      void queryClient.invalidateQueries({ queryKey: binaryBlobKeys.all, type: 'active' });
    });
    await settle();
  }
  // Read 2 was superseded by read 3: its download is aborted, read 3 runs.
  expect(blobReads).toHaveLength(3);
  expect(blobSignals[1]?.aborted).toBe(true);
  expect(blobSignals[2]?.aborted).toBe(false);
});

const STORED = 'kortix-attachment://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333';

function StoredCard({ refValue }: { refValue: string }) {
  seeInline(useStoredMediaStream(refValue));
  return null;
}

test('a stored stream uses the host route without a sandbox and opts out after a playback error', async () => {
  await mount(<UiProvider config={{ sessionAttachmentMediaPath: '/api/session-attachment-media' }}><StoredCard refValue={STORED} /></UiProvider>);
  expect(inline?.url).toBe(`/api/session-attachment-media/${STORED.split('://')[1]}`);
  expect(inline?.active).toBe(true);
  expect(cookieMints).toEqual([]);
  expect(revisionReads).toBe(0);
  await act(async () => inline?.onError());
  expect(inline).toMatchObject({ active: false, url: null });
});

test('a host without a same-origin route keeps its existing Blob read', async () => {
  await mount(<StoredCard refValue={STORED} />);
  expect(inline).toMatchObject({ active: false, url: null });
});

for (const status of [206, 403, 404, 416, 503]) {
  test(`scoped media: ${status} only probes the volume, never the daemon`, async () => {
    const requests: string[] = [];
    const endpoint = '/api/session-workspace-media/p1/s1?path=%2Fworkspace%2Fclips%2Fstage+test.mp4';
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method ?? 'GET'} ${input} ${new Headers(init?.headers).get('range')}`);
      return status === 206
        ? new Response('x', { status, headers: { etag: '"r1"' } })
        : Response.json({ code: 'volume_read_failed' }, { status });
    }, { preconnect: globalThis.fetch.preconnect });
    await mount(
      <UiProvider config={{ sessionWorkspaceMediaPath: '/api/session-workspace-media' }}>
        <SessionIdsProvider projectId="p1" sessionId="s1">
          <InlineCard path={VIDEO} />
        </SessionIdsProvider>
      </UiProvider>,
    );
    expect(requests).toEqual([`GET ${endpoint} bytes=0-0`]);
    expect(inline).toMatchObject({ active: status === 206, url: status === 206 ? `${endpoint}&v=%22r1%22` : null });
  });
}
