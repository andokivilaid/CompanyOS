import { afterEach, expect, mock, test } from 'bun:test';

import { downloadOf, downloadTarget, openInDefaultApp, rememberDownload, showInFolder, type FileTarget } from './file-operations';

const realWindow = globalThis.window;
afterEach(() => {
  globalThis.window = realWindow;
});

function shell(results: Record<string, unknown> = {}) {
  const invoke = mock(async (cmd: string, _args?: unknown) => results[cmd] ?? null);
  // The page global the desktop shell sets.
  globalThis.window = { kortixDesktop: { files: true }, __TAURI__: { core: { invoke } } } as unknown as Window & typeof globalThis;
  return invoke;
}

const target = (over: Partial<FileTarget['source']> = {}): FileTarget => ({
  path: '/workspace/q3.pdf',
  name: 'q3.pdf',
  source: { id: 's', download: mock(async () => {}), read: mock(async () => new Blob(['x'])), ...over },
});

test('in a browser the file source downloads', async () => {
  globalThis.window = {} as Window & typeof globalThis;
  const file = target();
  await downloadTarget(file);
  expect(file.source.download).toHaveBeenCalledWith('/workspace/q3.pdf', 'q3.pdf');
});

test('two actions on one file read it once', async () => {
  const invoke = shell({ file_stage: { id: 'copy-1' }, file_open: { opened: true } });
  const file = target({ id: 'once' });
  await openInDefaultApp(file);
  await openInDefaultApp(file);
  expect(file.source.read).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'file_open')).toHaveLength(2);
});

test('a copy that failed is read again', async () => {
  shell({ file_stage: { id: 'copy-2' }, file_open: { opened: true } });
  const read = mock(async () => new Blob(['x']));
  read.mockImplementationOnce(async () => {
    throw new Error('asleep');
  });
  const file = target({ id: 'retry', read });
  await expect(openInDefaultApp(file)).rejects.toThrow('asleep');
  await openInDefaultApp(file);
  expect(read).toHaveBeenCalledTimes(2);
});

test('only a finished download is remembered', () => {
  const file = target({ id: 'dl' });
  const base = { id: '1', key: 'dl\n/workspace/q3.pdf', name: 'q3.pdf', canOpen: true };
  rememberDownload({ ...base, state: 'cancelled' });
  expect(downloadOf(file)).toBeUndefined();
  rememberDownload({ ...base, state: 'completed' });
  expect(downloadOf(file)?.id).toBe('1');
});

test('Show in Finder saves a file that is not here yet, then opens its folder with no toast', async () => {
  const invoke = shell();
  const save = mock(async () => {});
  await showInFolder('chart', save);
  await showInFolder('chart', save);
  expect(save).toHaveBeenCalledTimes(1);
  const done = { id: '7', key: 'chart', name: 'chart.png', canOpen: true, state: 'completed' as const };
  expect(rememberDownload(done)).toBe(true);
  // The next download of the same file is an ordinary one.
  expect(rememberDownload(done)).toBe(false);
  await showInFolder('chart', save);
  expect(save).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls.at(-1)).toEqual(['file_reveal', { id: '7' }]);
});

test('a saved file that was moved is saved again', async () => {
  const invoke = shell();
  rememberDownload({ id: '8', key: 'moved', name: 'a.png', canOpen: true, state: 'completed' });
  invoke.mockImplementationOnce(async () => {
    throw new Error('a.png was moved or deleted.');
  });
  const save = mock(async () => {});
  await showInFolder('moved', save);
  expect(save).toHaveBeenCalledTimes(1);
});
