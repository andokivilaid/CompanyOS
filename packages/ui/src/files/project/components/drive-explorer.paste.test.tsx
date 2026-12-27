/**
 * A multi-item Paste in the session's Files panel stops once the page shows
 * another session (KRTX-5858): the items not yet started stay where they are,
 * in both sessions, and one toast, on top of "Pasted 1 item", says why. Files
 * and a Space's folder paste into a drive, which no session switch changes:
 * there every item lands.
 *
 * Real explorer, sandbox source, mutations, scope and file client; only the
 * SDK's workspace-volume HTTP calls, the box rename, the listing and the
 * toasts are synthetic.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FileExplorerSource } from '../explorer-source';

const browser = new Window({ url: 'http://localhost/workspaces/p1/sessions/A' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  KeyboardEvent: browser.KeyboardEvent, MutationObserver: browser.MutationObserver, DOMRect: browser.DOMRect,
  getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

/** Every write, as `<session> <op> <paths>`. */
const writes: string[] = [];
const toasts: string[] = [];
let box: 'stopped' | 'running' = 'stopped';
/** Runs once, during the next request. */
let duringRequest: (() => void) | null = null;
const request = () => {
  duringRequest?.();
  duringRequest = null;
};

const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getWorkspaceVolume: async (_p: string, session: string) => {
    if (box === 'running') request();
    return { name: `kws-${session}`, region: null, mount: '/workspace', box, writable: box === 'stopped' };
  },
  moveWorkspaceVolumeFile: async (_p: string, session: string, from: string, to: string) => {
    writes.push(`${session} move ${from} ${to}`);
    request();
  },
  readWorkspaceVolumeFile: async () => ({ blob: new Blob(['x']), version: '"v1"' }),
  writeWorkspaceVolumeFile: async (_p: string, session: string, path: string, body: Blob) => {
    writes.push(`${session} write ${path}`);
    request();
    return { path, size: body.size, version: 'v2' };
  },
  renameFile: async (from: string, to: string) => void writes.push(`box move ${from} ${to}`),
}));
const realToast = await import('../../../primitives/toast');
mock.module('../../../primitives/toast', () => ({
  ...realToast,
  successToast: (message: string) => toasts.push(`ok: ${message}`),
  errorToast: (message: string) => toasts.push(`failed: ${message}`),
}));

const { DriveExplorer } = await import('./drive-explorer');
const { FileExplorerSourceProvider } = await import('../explorer-source');
const { sandboxExplorerSource } = await import('../../runtime/sandbox-explorer-source');
const { ProjectFilesProvider } = await import('../context');
const { setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
const { createFilesStore, FilesStoreProvider } = await import('../../../internal/stores/files-store');
const { TestUiHost } = await import('../../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const { defaultUiMessages } = await import('../../../i18n');
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;

const idle = () => ({ data: undefined, isLoading: false, error: null, refetch: async () => undefined });
const EMPTY_FOLDER = { ...idle(), data: [] };
/** The session panel's source: its capabilities and mutations are the real ones, its reads are not what is tested. */
const sessionSource: FileExplorerSource = {
  ...sandboxExplorerSource,
  useFileList: () => EMPTY_FOLDER,
  useReadinessParked: () => false,
  useGitStatus: () => ({ data: [] }),
  useFileEventInvalidation: () => {},
  useFileSearch: idle,
};
const driveMove = { mutateAsync: async ({ from, to }: { from: string; to: string }) => {
  writes.push(`drive move ${from} ${to}`);
  request();
}, isPending: false };
/** Files and a Space's folder: a drive's own paths, whichever session is open. */
const driveSource: FileExplorerSource = {
  ...sessionSource,
  capabilities: { write: true, search: false, hiddenToggle: false, gitStatusChip: false },
  useFileRename: () => driveMove,
};

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const undos: Array<() => void> = [];
const openSession = (sessionId: string) => undos.push(setSessionDriveFilesScope({ projectId: 'p1', sessionId, queryClient }));
const switchToB = () => {
  duringRequest = () => openSession('B');
};

let root: Root | null = null;
let store: ReturnType<typeof createFilesStore>;

beforeEach(() => {
  store = createFilesStore();
  store.getState().navigateToPath('/workspace/dest');
  box = 'stopped';
  openSession('A');
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  while (undos.length) undos.pop()?.();
  queryClient.clear();
  writes.length = 0;
  toasts.length = 0;
  duringRequest = null;
});

afterAll(() => {
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** Puts a.txt and b.txt on the clipboard and presses ⌘V in /workspace/dest. */
async function paste(operation: 'copy' | 'cut', source = sessionSource) {
  store.getState().setClipboardItems(
    ['a.txt', 'b.txt'].map((name) => ({ name, path: `/workspace/${name}`, type: 'file' as const })),
    operation,
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <IntlTestProvider locale="en" messages={defaultUiMessages} onError={() => {}}>
        <TestUiHost params={{ id: 'p1' }} pathname="/workspaces/p1/sessions/A">
          <QueryClientProvider client={queryClient}>
            <ProjectFilesProvider value={{ projectId: 'p1', ref: 'A', defaultBranch: 'main' }}>
              <FileExplorerSourceProvider value={source}>
                <FilesStoreProvider store={store}><DriveExplorer /></FilesStoreProvider>
              </FileExplorerSourceProvider>
            </ProjectFilesProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true })));
  for (let i = 0; i < 20; i++) await act(async () => new Promise((r) => setTimeout(r, 1)));
}

const STOPPED = 'failed: Failed to paste: You switched sessions before this finished, so it stopped. Nothing else was changed.';
const onClipboard = () => store.getState().clipboardItems.map((item) => item.name);

test('Copy: the page switches to B during the first item, so the second is copied in neither session', async () => {
  switchToB();
  await paste('copy');
  expect(writes).toEqual(['A write /workspace/dest/a.txt']);
  expect(toasts).toEqual(['ok: Pasted 1 item', STOPPED]);
});

test('Cut: the page switches to B during the first item, so the second is moved in neither session and stays on the clipboard', async () => {
  switchToB();
  await paste('cut');
  expect(writes).toEqual(['A move /workspace/a.txt /workspace/dest/a.txt']);
  expect(toasts).toEqual(['ok: Pasted 1 item', STOPPED]);
  expect(onClipboard()).toEqual(['b.txt']);
});

test('A runs, so the first item itself stops at the switch: one toast for the whole Paste, nothing moves', async () => {
  box = 'running';
  switchToB();
  await paste('cut');
  expect(writes).toEqual([]);
  expect(toasts).toEqual([STOPPED]);
  expect(onClipboard()).toEqual(['a.txt', 'b.txt']);
});

test('no switch: every item is pasted, and a Cut empties the clipboard', async () => {
  await paste('cut');
  expect(writes).toEqual(['A move /workspace/a.txt /workspace/dest/a.txt', 'A move /workspace/b.txt /workspace/dest/b.txt']);
  expect(toasts).toEqual(['ok: Pasted 2 items']);
  expect(onClipboard()).toEqual([]);
});

test('no switch: every item is copied, and a Copy stays on the clipboard', async () => {
  await paste('copy');
  expect(writes).toEqual(['A write /workspace/dest/a.txt', 'A write /workspace/dest/b.txt']);
  expect(toasts).toEqual(['ok: Pasted 2 items']);
  expect(onClipboard()).toEqual(['a.txt', 'b.txt']);
});

test('a Paste into a drive goes on when a session opens: its folder is no session’s', async () => {
  switchToB();
  await paste('cut', driveSource);
  expect(writes).toEqual(['drive move /workspace/a.txt /workspace/dest/a.txt', 'drive move /workspace/b.txt /workspace/dest/b.txt']);
  expect(toasts).toEqual(['ok: Pasted 2 items']);
});
