import { beforeAll, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

/**
 * A re-open of the Files page finds the versions and the folder cached, so its
 * first frame holds the files, not a loading frame that the files then replace.
 * Real: the page, its list items and its folder read. Every other import is a stub.
 */

const host =
  (name: string) =>
  ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement(name, props, children);
const Empty = () => null;
const query = (data: unknown) => ({ data, isPending: data === undefined, isFetching: false, isError: false, refetch: async () => {} });

/** The rows each render handed to the list, first render first. */
const frames: number[] = [];
/** The version each folder read asked for. */
const refs: string[] = [];
let branches: unknown;

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': {
    View: host('view'),
    Pressable: host('pressable'),
    ScrollView: host('scroll'),
    Platform: { OS: 'android' },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  },
  'react-native-reanimated': {
    default: {
      View: host('animated'),
      FlatList: ({ data }: { data: unknown[] }) => {
        frames.push(data.length);
        return null;
      },
    },
  },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
  '@/components/kortix/collapsible-large-header': {
    useCollapsibleHeaderScroll: () => ({ scrollY: { value: 0 }, onScroll: Empty, headerInset: 0 }),
  },
  '@/components/kortix/native-menu-button': { NATIVE_MENU_AVAILABLE: false },
  '@/lib/utils/theme': { THEME: { light: { background: 'b' }, dark: { background: 'b' } } },
  '@/lib/projects/hooks': {
    useProjectBranches: () => query(branches),
    useProjectDirectory: (_project: string, ref: string) => {
      refs.push(ref);
      return { ...query(ref ? { pages: [{ files: [{ path: 'notes.md', type: 'file', size: 3 }] }] } : undefined), hasNextPage: false };
    },
    useProjectFileSearch: () => query(undefined),
  },
  '@/lib/files/tree-search': {
    directoryChildren: (pages: Array<{ files: unknown[] }>) => ({ dirs: ['docs'], files: pages.flatMap((page) => page.files) }),
    isCutDirectory: () => false,
  },
};
const source = readFileSync(`${import.meta.dir}/FilesNavPage.tsx`, 'utf8');
const stubs: Record<string, Record<string, unknown>> = {};
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (name === 'react' || name === '@/lib/files/files-list-items') continue;
  stubs[name] ??= { ...fakes[name] };
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in stubs[name])) stubs[name][key] = Empty;
  }
}
for (const [name, values] of Object.entries(fakes)) stubs[name] ??= values;
for (const [name, values] of Object.entries(stubs)) mock.module(name, () => values);

let FilesNavPage: typeof import('./FilesNavPage').FilesNavPage;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ FilesNavPage } = await import('./FilesNavPage'));
});

const page = () => <FilesNavPage page={{ id: 'files', label: 'Files' }} projectId="w1" />;

test('a re-open draws the files in its first frame; a first open waits for the versions, then reads the default one', async () => {
  let tree!: ReactTestRenderer;
  branches = { default_branch: 'main', branches: [] };
  await act(async () => {
    tree = create(page());
  });
  expect(frames[0]).toBeGreaterThan(0);
  expect(refs[0]).toBe('main');
  await act(async () => tree.unmount());

  frames.length = 0;
  refs.length = 0;
  branches = undefined;
  await act(async () => {
    tree = create(page());
  });
  expect(frames.at(-1)).toBe(0);
  expect(refs.at(-1)).toBe('');
  branches = { default_branch: 'main', branches: [] };
  await act(async () => tree.update(page()));
  expect(frames.at(-1)).toBeGreaterThan(0);
  expect(refs.at(-1)).toBe('main');
  await act(async () => tree.unmount());
});
