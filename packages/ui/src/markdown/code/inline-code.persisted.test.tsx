import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

/**
 * A file path in a reply opens from where the session keeps the file, with its
 * computer stopped: a Drive mount opens in the preview, which says why when it
 * does not read; a /workspace file is asked of the Workspace Volume.
 */

const browser = new Window({ url: 'http://localhost/' });
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement,
  Element: browser.Element, Node: browser.Node, getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { configurable: true, value });

const computerReads: string[] = [];
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  readRuntimeTextFile: async (path: string) => { computerReads.push(path); throw new Error('The computer is stopped'); },
  getRuntimeProjectInfo: async () => { throw new Error('The computer is stopped'); },
  getRuntimePathInfo: async () => { throw new Error('The computer is stopped'); },
}));
const read = await import('../../internal/files/runtime-file-read');
mock.module('../../internal/files/runtime-file-read', () => ({ ...read, readRuntimeFileWithRetry: (_: string, run: () => Promise<unknown>) => run() }));
const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  getWorkspaceVolume: async () => ({ name: 'v', region: null, mount: '/workspace', box: 'stopped', writable: true }),
  readWorkspaceVolumeFile: async (_p: string, _s: string, path: string) => {
    if (path !== '/workspace/draft.md') throw new sdk.ApiError('File or folder not found', { status: 404 });
    return { blob: new Blob(['draft']), version: '"1"' };
  },
}));

const { QueryClient } = await import('@tanstack/react-query');
const { createRoot } = await import('react-dom/client');
const { setSessionDriveFilesScope } = await import('../../internal/files/session-drive-files');
const { useSessionBrowserStore } = await import('../../internal/stores/session-browser-store');
const { useFilePreviewStore } = await import('../../internal/stores/file-preview-store');
const { ClickableInlineCode } = await import('./inline-code');

let root: Root | undefined;
let undo: () => void;
const opened: string[] = [];
beforeEach(() => {
  opened.length = computerReads.length = 0;
  useSessionBrowserStore.setState({ activeSessionId: 's1' });
  useFilePreviewStore.setState({ openPreview: (path: string) => { opened.push(path); } });
  undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient: new QueryClient() });
});
afterEach(async () => { undo(); await act(async () => root?.unmount()); });

async function click(path: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(<ClickableInlineCode>{path}</ClickableInlineCode>));
  const button = () => host.querySelector<HTMLElement>('[role=button]');
  expect(button()).not.toBeNull();
  await act(async () => button()?.click());
  // The file opens, or its path stops being a button; then once more, for anything that comes after.
  const tick = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  for (const deadline = Date.now() + 4_000; !opened.length && button() && Date.now() < deadline;) await tick();
  await tick();
  return host;
}

test.each([
  ['/drives/project/studio/cuts/clip-a.mp4', '/drives/project/studio/cuts/clip-a.mp4'],
  ['/workspace/draft.md', 'draft.md'],
])('%s opens while the computer is stopped, and the computer is not asked', async (path, target) => {
  await click(path);
  expect(opened).toEqual([target]);
  expect(computerReads).toEqual([]);
});

test('a /workspace file the volume does not have stops being a button', async () => {
  const host = await click('/workspace/gone.md');
  expect(opened).toEqual([]);
  expect(host.querySelector('[role=button]')).toBeNull();
  expect(computerReads).toEqual([]);
});
