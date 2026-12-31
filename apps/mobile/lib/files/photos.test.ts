import { beforeEach, expect, mock, test } from 'bun:test';

/** One tap saves to Photos; what Photos does not take is still saved as a file; Share keeps the file's own name. */
const platform = { OS: 'ios' };
const shared: unknown[] = [];
const fileSaves: string[] = [];
let folderAnswer: unknown;
let native: { savePhoto?: (uri: string, name: string, mime: string) => Promise<boolean>; share?: (...args: string[]) => Promise<void> } | null = null;
let cached: string[] = [];
const deleted: string[] = [];

mock.module('react-native', () => ({ Platform: platform, Share: { share: async (content: unknown) => void shared.push(content) } }));
mock.module('expo', () => ({ requireOptionalNativeModule: () => native }));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  readDirectoryAsync: async () => cached,
  deleteAsync: async (uri: string) => void deleted.push(uri),
  makeDirectoryAsync: async () => {},
  moveAsync: async () => {},
  getContentUriAsync: async (uri: string) => uri.replace('file:///', 'content://app/'),
}));
mock.module('./save-to-device', () => ({
  saveFileToDevice: async (_uri: string, name: string) => {
    fileSaves.push(name);
    return folderAnswer;
  },
}));
const { canSaveAll, canShare, saveAllToPhone, saveToPhone, shareFile } = await import('./photos');

beforeEach(() => {
  platform.OS = 'ios';
  native = null;
  cached = [];
  shared.length = fileSaves.length = deleted.length = 0;
  folderAnswer = { status: 'saved', name: 'x', folder: 'Downloads' };
});

test('an image goes to Photos; a refusal, a rejected format and a document go to a folder', async () => {
  const mimes: string[] = [];
  native = { savePhoto: async (_uri, name, mime) => { mimes.push(mime); if (name === 'odd.webm') throw new Error('format'); return name !== 'no.png'; } };
  expect(await saveToPhone('file:///a', 'a.png')).toEqual({ status: 'saved', name: 'a.png', folder: 'Photos' });
  expect(fileSaves).toEqual([]);
  for (const name of ['no.png', 'odd.webm', 'notes.md']) expect(await saveToPhone('file:///a', name)).toMatchObject({ folder: 'Downloads' });
  expect(fileSaves).toEqual(['no.png', 'odd.webm', 'notes.md']);
  expect(mimes).toEqual(['image/png', 'image/png', 'video/webm']);
});

test('Download all goes on past a failure, and never opens a panel per file on iPhone', async () => {
  const files = ['a.png', 'gone.png', 'no.png', 'b.mp4'].map((name) => ({ name }));
  const fetch = async ({ name }: { name: string }) => {
    if (name === 'gone.png') throw new Error('404');
    return `file:///cache/${name}`;
  };
  native = { savePhoto: async (_uri, name) => name !== 'no.png' };
  expect(await saveAllToPhone(files, fetch)).toBe(2);
  expect(fileSaves).toEqual([]);
  // The cached copies are gone.
  expect(deleted).toEqual(['file:///cache/a.png', 'file:///cache/no.png', 'file:///cache/b.mp4']);

  // Android without Photos: a closed folder picker is not opened again.
  platform.OS = 'android';
  native = { savePhoto: async () => false };
  folderAnswer = { status: 'cancelled' };
  expect(await saveAllToPhone(files, fetch)).toBe(0);
  expect(fileSaves).toEqual(['a.png']);
});

test('Share hands over the file under its own name, and drops only old copies', async () => {
  cached = [`share-${Date.now() - 2 * 60 * 60 * 1000}`, `share-${Date.now()}`, 'other'];
  await shareFile('file:///cache/download-1', 'my photo.png');
  expect((shared[0] as { url: string }).url).toMatch(/share-\d+\/my%20photo\.png$/);
  expect(deleted).toEqual([`file:///cache/${cached[0]}`]);

  platform.OS = 'android';
  const sent: string[][] = [];
  native = { share: async (...args) => void sent.push(args) };
  await shareFile('file:///cache/download-1', 'clip.mp4');
  expect(sent[0]![0]).toMatch(/^content:\/\/app\/cache\/share-\d+\/clip\.mp4$/);
  expect(sent[0]!.slice(1)).toEqual(['clip.mp4', 'video/mp4']);
});

test('a build without the native half offers only what it can do', () => {
  expect([canSaveAll(), canShare()]).toEqual([false, true]);
  platform.OS = 'android';
  expect([canSaveAll(), canShare()]).toEqual([true, false]);
});
