import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

const win = new Window({ url: 'http://localhost:3000/' });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document, navigator: win.navigator, location: win.location, getComputedStyle: win.getComputedStyle.bind(win) });

let oneTree = false;
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({ ...sdkReact, useFeatureFlag: (_: string, key: string) => ({ enabled: key === 'config_one_tree' && oneTree, isLoading: false }) }));
const nextNavigation = await import('next/navigation');
mock.module('next/navigation', () => ({ ...nextNavigation, useSearchParams: () => new URLSearchParams(win.location.search) }));
const { createFilesStore, FilesStoreProvider } = await import('@kortix/ui/internal/stores/files-store');
const { createRoot } = await import('react-dom/client');
const notices: string[] = [];
const toast = await import('@kortix/ui/toast');
mock.module('@kortix/ui/toast', () => ({ ...toast, infoToast: (message: string) => notices.push(message) }));
const { DrivePathInUrl, useStepUp } = await import('./files-view');

let root: Root | null = null;
beforeEach(() => { jest.useFakeTimers(); });
afterEach(async () => {
  await act(async () => root?.unmount());
  jest.useRealTimers();
});

test.each([
  [false, 'Project/Memory/people', '/Project/Memory/people/ana.md'],
  [true, 'Project/Memory/people', '/Memory/people/ana.md'],
  [true, 'Memory/people', '/Memory/people/ana.md'],
])('a file link opens its file where the workspace keeps it: one tree=%p, %s', async (on, folder, file) => {
  oneTree = on;
  win.history.replaceState(null, '', `/workspaces/p/drive?path=${folder}&file=ana.md`);
  const store = createFilesStore();
  const host = document.createElement('div');
  root = createRoot(host as unknown as Element);
  await act(async () => root?.render(<FilesStoreProvider store={store}><DrivePathInUrl personal={null} projectId="p" /></FilesStoreProvider>));
  expect(`/${store.getState().selectedFilePath?.replace(/^\//, '')}`).toBe(file);
  await act(async () => { jest.advanceTimersByTime(350); }); // the debounce that writes the folder to the URL
  expect(win.location.search).toBe(`?path=${file.slice(1).replace('/ana.md', '')}&file=ana.md`);
});

/** The Files view's step-up, over folders that list, that are missing, or that fail another way. */
async function stepUp(start: string, state: (path: string) => 'listed' | 'missing' | 'failed', then?: string) {
  let path = start;
  notices.length = 0;
  function View() {
    useStepUp(state(path) === 'missing', state(path) === 'listed', path, (next) => { path = next === '/' ? next : `/${next}`; });
    return null;
  }
  root = createRoot(document.createElement('div'));
  const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => root?.render(<View />)); };
  await settle();
  if (then) { path = then; await settle(); }
  return path;
}

test('a link to a folder that does not open lands on the nearest one that does, and says so once', async () => {
  expect(await stepUp('/Project/studio/cuts', (path) => (path === '/Project' ? 'listed' : 'missing'))).toBe('/Project');
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('cuts');
  expect(notices[0]).toContain('you don’t have access');
});

test('a folder the person opens themself is never called the closest one', async () => {
  const state = (path: string) => (path === '/Team/secret' ? 'missing' : path === '/Team' ? 'failed' : 'listed');
  expect(await stepUp('/Team/secret', state, '/Other')).toBe('/Other');
  expect(notices).toEqual([]);
});
