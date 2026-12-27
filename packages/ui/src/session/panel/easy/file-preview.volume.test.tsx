import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import type { FileSource } from '../../../files/viewer/file-source';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create } from 'react-test-renderer';

/**
 * The session panel's file preview while the computer does not run and /workspace is its Workspace Volume:
 * an HTML page (the plain viewer branch) is rendered from the bytes it read, never from the stopped computer's
 * preview server. While it runs (or without a volume), the live preview server, as before. The viewer is
 * stubbed to see what it is handed.
 */
let source: 'volume' | 'running-volume' | 'pending' | 'other' = 'volume';
const realVolume = await import('../../../internal/files/session-workspace-volume');
mock.module('../../../internal/files/session-workspace-volume', () => ({ ...realVolume, useWorkspaceVolumeSource: () => source }));
const realHooks = await import('../../../files/runtime/hooks');
mock.module('../../../files/runtime/hooks', () => ({
  ...realHooks,
  useFileContent: () => ({ data: { type: 'text', content: '<h1>Volume page</h1>' }, isLoading: false, isError: false, error: null, dataUpdatedAt: 1 }),
}));
const handed: Array<{ bytesOnly?: boolean; content: string }> = [];
mock.module('../../../files/viewer/file-viewer', () => ({
  isSvg: () => false,
  FileViewer: (props: { bytesOnly?: boolean; content: string }) => {
    handed.push({ bytesOnly: props.bytesOnly, content: props.content });
    return null;
  },
}));
// A rich file (a database, a workbook) goes to the shared renderer: stubbed to see the source it reads and saves through.
const { useFileSource } = await import('../../../files/viewer/file-source');
const realRenderer = await import('../../../files/viewer/file-content-renderer');
const rich: Array<{ source: string; files: FileSource; onUnsavedChange?: (unsaved: boolean) => void }> = [];
mock.module('../../../files/viewer/file-content-renderer', () => ({
  ...realRenderer,
  FileContentRenderer: (props: { onUnsavedChange?: (unsaved: boolean) => void }) => {
    const files = useFileSource();
    rich.push({ source: files.id, files, onUnsavedChange: props.onUnsavedChange });
    return null;
  },
}));
const { FilePreview } = await import('./file-preview');

const win = new Window();
const globals: Record<string, unknown> = { window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(async () => {
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function open(state: typeof source) {
  source = state;
  handed.length = 0;
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
        <FilePreview path="/workspace/report/page.html" name="page.html" shareContext={{ projectId: 'p1', sessionId: 's1' }} onClose={() => {}} />
      </QueryClientProvider>,
    );
  });
  await act(async () => view?.unmount());
  return handed.at(-1);
}

test('an HTML page of a computer that does not run renders from the bytes it read', async () => {
  expect(await open('volume')).toEqual({ bytesOnly: true, content: '<h1>Volume page</h1>' });
});

test('pending and running volumes use bytes; only a confirmed legacy session uses the preview server', async () => {
  expect((await open('pending'))?.bytesOnly).toBe(true);
  expect((await open('running-volume'))?.bytesOnly).toBe(true);
  expect((await open('other'))?.bytesOnly).toBe(false);
});

test('a computer that starts while the viewer holds unsaved edits keeps the source they were opened from, until they are saved', async () => {
  source = 'volume';
  rich.length = 0;
  const tree = () => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
      <FilePreview path="/workspace/data/notes.sqlite" name="notes.sqlite" shareContext={{ projectId: 'p1', sessionId: 's1' }} onClose={() => {}} />
    </QueryClientProvider>
  );
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(tree());
  });
  expect(rich.at(-1)?.source).toBe('sandbox-workspace-volume');
  await act(async () => rich.at(-1)?.onUnsavedChange?.(true));
  source = 'other';
  await act(async () => view?.update(tree()));
  expect(rich.at(-1)?.source).toBe('sandbox-workspace-volume');
  await act(async () => rich.at(-1)?.onUnsavedChange?.(false));
  expect(rich.at(-1)?.source).toBe('sandbox-workspace');
  await act(async () => view?.unmount());
});

test('a workbook opened while the computer ran, saved after it stopped: the save keeps the version the draft was read at, so a newer file is refused', async () => {
  const { setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
  const { readVolumeBlob } = await import('../../../internal/files/session-workspace-volume');
  const path = '/workspace/out/budget.xlsx';
  let version = 1;
  const writes: Array<string | null> = [];
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'test' });
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const base = '/v1/workspaces/p1/sessions/s1/workspace-volume';
    if (url.pathname === base) return Response.json({ name: 'kws-s1', region: null, mount: '/workspace', box: 'stopped', writable: true });
    if (url.pathname !== `${base}/files/content`) throw new Error(`Unexpected request: ${url}`);
    if (request.method === 'GET') return new Response(new Uint8Array([80, 75, 3, 4, version]), { headers: { etag: `"v${version}"` } });
    const ifMatch = request.headers.get('if-match');
    writes.push(ifMatch);
    if (ifMatch !== null && ifMatch !== `"v${version}"`) return Response.json({ code: 'file_changed', error: 'changed' }, { status: 409 });
    return Response.json({ path, size: 5, version: `v${++version}` });
  }, { preconnect: globalThis.fetch.preconnect }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  const undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  source = 'other';
  rich.length = 0;
  let view: ReturnType<typeof create> | null = null;
  try {
    await act(async () => {
      view = create(
        <QueryClientProvider client={queryClient}>
          <FilePreview path={path} name="budget.xlsx" shareContext={{ projectId: 'p1', sessionId: 's1' }} onClose={() => {}} />
        </QueryClientProvider>,
      );
    });
    // The running computer's workbook source: the grid's draft is made from bytes read at v1.
    const files = rich.at(-1)?.files;
    if (!files?.save) throw new Error('The workbook source does not save');
    const draft = await readVolumeBlob({ projectId: 'p1', sessionId: 's1' }, path);
    // The computer stops; another writer saves v2; then the grid saves its v1 draft.
    version = 2;
    await expect(files.save(path, new File([new Uint8Array([1])], 'budget.xlsx'), files.versionOf?.(draft))).rejects.toMatchObject({ code: 'file_changed' });
    expect(writes).toEqual(['"v1"']);
  } finally {
    await act(async () => view?.unmount());
    undo();
    fetchSpy.mockRestore();
  }
});
