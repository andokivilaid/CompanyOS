/**
 * What the change output sheet draws and what it refuses, by platform: Android's
 * WebView stays blank, with no error, on a page that carries more than about
 * 10 MB, so the read says `tooLarge` and hands over no bytes.
 */
import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';
import type { LoadedOutputFile } from './use-change-output-file';

const platform = { OS: 'ios' };
let fileSize = 0;
let downloadStatus = 200;
const downloads: string[] = [];
const deleted: string[] = [];
mock.module('react-native', () => ({ Platform: platform }));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  makeDirectoryAsync: async () => {},
  downloadAsync: async (url: string, uri: string) => {
    downloads.push(`${url} → ${uri}`);
    return { status: downloadStatus, uri, headers: {} };
  },
  getInfoAsync: async () => ({ exists: true, size: fileSize }),
  deleteAsync: async (uri: string) => void deleted.push(uri),
}));
mock.module('@kortix/sdk', () => ({
  ApiError: class extends Error {
    status: number;
    constructor(message: string, { status }: { status: number }) {
      super(message);
      this.status = status;
    }
  },
  workspaceFileRawRequest: async (project: string, path: string, ref: string) => ({ url: `${project}/${path}@${ref}`, headers: {} }),
}));
mock.module('@/lib/files/hooks', () => ({ fileToDataURL: async () => 'data:;base64,AAAA' }));
mock.module('@/lib/projects/hooks', () => ({ projectKeys: {} }));

let useChangeOutputFile: typeof import('./use-change-output-file').useChangeOutputFile;
let query: ReturnType<typeof useChangeOutputFile>;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ useChangeOutputFile } = await import('./use-change-output-file'));
});

let tree: ReactTestRenderer | undefined;
const client = new QueryClient();
afterEach(async () => {
  await act(async () => tree?.unmount());
  client.clear();
  downloadStatus = 200;
  downloads.length = 0;
  deleted.length = 0;
});

async function read(path: string): Promise<LoadedOutputFile | undefined> {
  function Probe() {
    query = useChangeOutputFile('synthetic', path, 'head');
    return null;
  }
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  // React Query hands the result over on a 0 ms timer.
  await act(async () => {
    do await new Promise((resolve) => setTimeout(resolve, 0));
    while (query.isLoading);
  });
  return query.data;
}

test.each([
  ['android', 9, 'report.pdf', false],
  ['android', 12, 'report.pdf', true],
  ['android', 12, 'brief.docx', true],
  ['android', 12, 'forecast.xlsx', true],
  ['android', 12, 'photo.png', true],
  ['ios', 12, 'photo.png', false],
  ['ios', 12, 'report.pdf', false],
  ['ios', 16, 'photo.png', true],
])('%s: a %d MB %s is too large: %p', async (os, megabytes, path, tooLarge) => {
  platform.OS = os;
  fileSize = megabytes * 1024 * 1024;
  const file = await read(path);
  expect(file?.tooLarge).toBe(tooLarge);
  if (tooLarge) expect(file?.dataUrl).toBeNull();
  // The cache copy stays for Download and Share.
  expect(file?.uri).toBe(`file:///cache/review-outputs/head/${path}`);
});

test('a file downloads once from the change to its cache file', async () => {
  await read('report.pdf');
  expect(downloads).toEqual(['synthetic/report.pdf@head → file:///cache/review-outputs/head/report.pdf']);
  expect(deleted).toEqual([]);
});

test('a file the server refuses reports its status and leaves no cache file', async () => {
  downloadStatus = 404;
  expect(await read('gone.pdf')).toBeUndefined();
  expect(query.error).toMatchObject({ status: 404 });
  // A missing file is not read again.
  expect(downloads).toHaveLength(1);
  expect(deleted).toEqual(['file:///cache/review-outputs/head/gone.pdf']);
});
