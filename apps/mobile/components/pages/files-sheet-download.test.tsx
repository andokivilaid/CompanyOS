import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React from 'react';
import { type ReactTestInstance, type ReactTestRenderer, act, create } from 'react-test-renderer';

/**
 * The Files page's file sheet (KRTX-5797): Download saves the file's raw bytes
 * (`GET /workspaces/:id/files/raw`, streamed to disk by `downloadToDevice`),
 * never the text the preview read, which is UTF-8 and corrupts a binary file.
 * Real: the sheet body. Every other import is a stub.
 */

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);
const Empty = () => null;

/** What the preview's text read answers. */
let content: { data?: { content: string }; isLoading: boolean; isPending: boolean; isError: boolean };
/** What the device save answers next; saved when empty. */
const saveAnswers: Array<() => Promise<unknown>> = [];
const downloads: Array<{ request: unknown; name: string }> = [];
const textWrites: string[] = [];
const toasts: string[] = [];

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('view'), Pressable: host('pressable'), ScrollView: host('scroll'), Platform: { OS: 'ios' } },
  'react-native-reanimated': { default: { View: host('animated') } },
  'expo-file-system/legacy': {
    cacheDirectory: 'file:///cache/',
    writeAsStringAsync: async (_target: string, text: string) => {
      textWrites.push(text);
    },
  },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  '@/components/ui/button': { Button: host('button') },
  '@/components/ui/text': { Text: host('text') },
  '@/components/kortix/pinned-bar': { PinnedBar: host('bar'), usePinnedBarInset: () => 56 },
  '@/components/kortix/toast-provider': {
    useToast: () => ({
      success: (text: string) => toasts.push(`success: ${text}`),
      error: (text: string) => toasts.push(`error: ${text}`),
    }),
  },
  '@/components/files/file-preview-webview': { FilePreviewBottomInsetContext: React.createContext(0) },
  '@/lib/haptics': { haptics: { tap() {}, success() {}, warning() {}, selection() {} } },
  '@/lib/utils/theme': { THEME: { light: { background: 'b' }, dark: { background: 'b' } } },
  '@/lib/projects/hooks': {
    useProjectFileContent: () => content,
    useProjectFileHistory: () => ({ data: undefined, isLoading: false }),
  },
  '@/lib/projects/projects-client': {
    workspaceFileRawRequest: async (projectId: string, path: string, ref: string) => ({
      url: `https://api.test/v1/workspaces/${projectId}/files/raw?path=${path}&ref=${ref}`,
      headers: { authorization: 'Bearer t' },
    }),
  },
  '@/lib/files/save-to-device': {
    downloadToDevice: async (request: unknown, name: string) => {
      downloads.push({ request, name });
      return (await saveAnswers.shift()?.()) ?? { status: 'saved', name, folder: 'Downloads' };
    },
    saveFileToDevice: async () => {
      throw new Error('the sheet saved something other than the downloaded file');
    },
  },
};
const source = readFileSync(`${import.meta.dir}/FilesNavPage.tsx`, 'utf8');
const stubs: Record<string, Record<string, unknown>> = {};
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (name === 'react') continue;
  stubs[name] ??= { ...fakes[name] };
  const values = stubs[name];
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in values)) values[key] = Empty;
  }
}
for (const [name, values] of Object.entries(fakes)) stubs[name] ??= values;
for (const [name, values] of Object.entries(stubs)) mock.module(name, () => values);

let FileSheetBody: typeof import('./FilesNavPage').FileSheetBody;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ FileSheetBody } = await import('./FilesNavPage'));
});

let tree: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  downloads.length = 0;
  textWrites.length = 0;
  toasts.length = 0;
  saveAnswers.length = 0;
});

async function open(file: { name: string; path: string }) {
  await act(async () => {
    tree = create(<FileSheetBody projectId="w1" ref_="main" file={file} onCopyTextChange={Empty} />);
  });
}
const download = (): ReactTestInstance => {
  const found = tree?.root.find(
    (node) =>
      node.type === 'button' &&
      node.findAll((child) => child.type === 'text' && String(child.props.children).startsWith('Download')).length > 0,
  );
  if (!found) throw new Error('no Download button');
  return found;
};
const press = () => act(async () => (download().props.onPress as () => void)());

test('Download saves the raw bytes of a binary file, never the text the preview read', async () => {
  // The text read of a PNG: the bytes decoded as UTF-8, not the file.
  content = { data: { content: '�PNG\r\n�' }, isLoading: false, isPending: false, isError: false };
  await open({ name: 'chart.png', path: 'images/chart.png' });

  await press();

  expect(downloads).toEqual([
    {
      request: { url: 'https://api.test/v1/workspaces/w1/files/raw?path=images/chart.png&ref=main', headers: { authorization: 'Bearer t' } },
      name: 'chart.png',
    },
  ]);
  expect(textWrites).toEqual([]);
  expect(toasts).toEqual(['success: Saved to Downloads']);
});

test('a file the preview cannot read as text still downloads, and the button waits for no text read', async () => {
  content = { data: undefined, isLoading: true, isPending: true, isError: false };
  await open({ name: 'archive.zip', path: 'bundle/archive.zip' });
  expect(download().props.disabled).toBe(false);

  content = { data: undefined, isLoading: false, isPending: false, isError: true };
  await open({ name: 'archive.zip', path: 'bundle/archive.zip' });
  await press();

  expect(downloads.map((d) => d.name)).toEqual(['archive.zip']);
  expect(textWrites).toEqual([]);
});

test('a cancel shows nothing, a failure shows its message, and both leave Download usable', async () => {
  content = { data: { content: 'notes' }, isLoading: false, isPending: false, isError: false };
  await open({ name: 'notes.txt', path: 'notes/notes.txt' });

  saveAnswers.push(async () => ({ status: 'cancelled' }));
  await press();
  expect(toasts).toEqual([]);
  expect(download().props.disabled).toBe(false);

  saveAnswers.push(async () => {
    throw new Error('Not found in this version. Refresh and try again.');
  });
  await press();
  expect(toasts).toEqual(['error: Not found in this version. Refresh and try again.']);
  expect(download().props.disabled).toBe(false);
});
