/**
 * An Android preview leaves no bytes behind (KRTX-6263). React Native keeps a
 * blob's bytes in the app's Java heap until `close()`, so a few 10 MB files
 * opened one after another filled it and closed the app. `heap` stands in for
 * that heap, `disk` for the cache folder.
 */
import { afterEach, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import * as sdk from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

const SANDBOX = 'https://sandbox.example/v1/p/synthetic/8000';
const MB = 1024 * 1024;
const heap = new Set<string>();
const disk = new Set<string>();
/** What the sandbox does with a raw download and with a blob read. */
let downloadStatus = 200;
let blobReadFails = false;
/** The downloaded file cannot be read back from the disk. */
let diskReadFails = false;
let fileSize = 10 * MB;
/** Resolves the download; undefined: it answers at once. */
let holdDownload: Promise<void> | undefined;

class NativeBlob {
  type = 'application/pdf';
  constructor(
    readonly path: string,
    readonly size: number,
  ) {
    heap.add(path);
  }
  close() {
    heap.delete(this.path);
  }
}
class NativeFileReader {
  result: string | null = null;
  onload?: () => void;
  onloadend?: () => void;
  readAsDataURL(blob: NativeBlob) {
    this.finish(`data:${blob.type};base64,QUJD`);
  }
  readAsText() {
    this.finish('ABC');
  }
  private finish(result: string) {
    queueMicrotask(() => {
      this.result = result;
      this.onload?.();
      this.onloadend?.();
    });
  }
}

mock.module('react-native', () => ({ Platform: { OS: 'android' } }));
mock.module('@/lib/logger', () => ({ log: { error: () => {}, warn: () => {} } }));
mock.module('@/components/session/SessionFileScope', () => ({ useSessionFileSource: () => null }));
mock.module('@kortix/sdk', () => ({
  ...sdk,
  fileDownloadRequest: async (path: string) => ({ url: `${SANDBOX}/file/raw?path=${path}`, headers: {} }),
  readBlob: async (path: string) => {
    if (blobReadFails) throw new sdk.ApiError('The sandbox is asleep', { status: 503 });
    return new NativeBlob(path, fileSize);
  },
  fetchSessionAttachment: async (ref: string) => new NativeBlob(ref, fileSize),
}));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  EncodingType: { Base64: 'base64' },
  downloadAsync: async (_url: string, uri: string) => {
    await holdDownload;
    disk.add(uri);
    return { status: downloadStatus, uri, headers: {} };
  },
  getInfoAsync: async (uri: string) => ({ exists: disk.has(uri), size: fileSize }),
  readAsStringAsync: async () => {
    if (diskReadFails) throw new Error('The file could not be read.');
    return 'QUJD';
  },
  deleteAsync: async (uri: string) => void disk.delete(uri),
}));

let useFilePreviewData: typeof import('./use-file-preview-data').useFilePreviewData;
beforeAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, FileReader: NativeFileReader });
  ({ useFilePreviewData } = await import('./use-file-preview-data'));
});

let client: QueryClient;
let tree: ReactTestRenderer | undefined;
let preview: ReturnType<typeof useFilePreviewData>;
beforeEach(() => {
  heap.clear();
  disk.clear();
  downloadStatus = 200;
  blobReadFails = false;
  diskReadFails = false;
  fileSize = 10 * MB;
  holdDownload = undefined;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await close();
  client.clear();
});

function Viewer({ path, name }: { path: string; name: string }) {
  const file = React.useMemo(() => ({ name, path, type: 'file' as const }), [name, path]);
  const state = useFilePreviewData(file, SANDBOX);
  React.useEffect(() => {
    preview = state;
  });
  return null;
}
/** React Query hands results over, and drops an unused query, on a 0 ms timer. */
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
async function open(path: string, name = path.split('/').pop() ?? '') {
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <Viewer path={path} name={name} />
      </QueryClientProvider>,
    );
  });
  await settle();
}
async function close() {
  await act(async () => tree?.unmount());
  tree = undefined;
  await settle();
}
/** Everything a file could leave behind: native bytes, a cached copy, a cache file. */
const left = () => ({
  heap: [...heap],
  cached: client.getQueryCache().getAll().filter((query) => query.state.data !== undefined).length,
  disk: [...disk],
});
const NOTHING = { heap: [], cached: 0, disk: [] };

test('files opened one after another each draw and leave nothing behind', async () => {
  for (const name of ['a.pdf', 'b.docx', 'c.xlsx', 'd.zip', 'e.sqlite', 'a.pdf']) {
    await open(`/workspace/${name}`);
    expect(preview.blobUrl).toEndWith(';base64,QUJD');
    expect(preview.size).toBe(10 * MB);
    expect([...heap]).toEqual([]);
    await close();
    expect(left()).toEqual(NOTHING);
  }
});

test('a PDF keeps its type, which the page needs to draw it', async () => {
  await open('/workspace/a.pdf');
  expect(preview.blobUrl).toBe('data:application/pdf;base64,QUJD');
});

test('a file over the limit is refused by its size and leaves nothing behind', async () => {
  fileSize = 12 * MB;
  await open('/workspace/a.pdf');
  expect(preview.blobTooLarge).toBe(true);
  expect(preview.blobUrl).toBeUndefined();
  expect(preview.size).toBe(12 * MB);
  expect({ heap: left().heap, disk: left().disk }).toEqual({ heap: [], disk: [] });
});

test.each([
  ['draws', 10],
  ['refuses', 12],
])('a sandbox with no raw download %s a %d MB file through the blob read, and releases the blob', async (outcome, megabytes) => {
  downloadStatus = 404;
  fileSize = megabytes * MB;
  await open('/workspace/a.pdf');
  expect(preview.blobUrl).toBe(outcome === 'draws' ? 'data:application/pdf;base64,QUJD' : undefined);
  expect(preview.size).toBe(fileSize);
  await close();
  expect(left()).toEqual(NOTHING);
});

test.each([
  ['a sandbox that does not answer', 'The sandbox is asleep'],
  ['a download that cannot be read', 'The file could not be read.'],
])('%s says why and leaves nothing behind, and Try again draws the file', async (_case, message) => {
  if (message === 'The sandbox is asleep') {
    downloadStatus = 503;
    blobReadFails = true;
  } else diskReadFails = true;
  await open('/workspace/a.pdf');
  expect(preview.isLoading).toBe(false);
  expect(preview.blobUrl).toBeUndefined();
  expect(preview.error?.message).toBe(message);
  expect(left()).toEqual(NOTHING);
  downloadStatus = 200;
  blobReadFails = diskReadFails = false;
  await act(async () => preview.retry());
  await settle();
  expect(preview.error).toBeFalsy();
  expect(preview.blobUrl).toBe('data:application/pdf;base64,QUJD');
});

test('a stored text attachment releases its blob once its text is read', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  await open(`kortix-attachment://${id}/${id}/${id}`, 'notes.txt');
  expect(preview.textContent).toBe('ABC');
  expect([...heap]).toEqual([]);
});

test('a preview closed while its file still downloads leaves nothing behind', async () => {
  let finish = () => {};
  holdDownload = new Promise((resolve) => (finish = resolve));
  await open('/workspace/a.pdf');
  expect(preview.isLoading).toBe(true);
  await close();
  finish();
  await settle();
  expect(left()).toEqual(NOTHING);
});
