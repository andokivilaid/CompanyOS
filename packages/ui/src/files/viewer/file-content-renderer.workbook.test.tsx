import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { binaryBlobKeys } from '@kortix/sdk/react';
import { setSessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { volumeFileSource } from '../runtime/file-source';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';

import type { FileSource } from './file-source';

/**
 * Which spreadsheet opens editable in the file viewer (KRTX-5748): only an `.xlsx`, only on a host that asks
 * (`editWorkbook`, the artifact editors flag), never read-only, never a drive mount's file. The workbook
 * renderer is stubbed to see what it is handed; Save must write the grid's bytes, untouched, over the file.
 */
type XlsxProps = {
  fileName: string;
  blob?: Blob | null;
  onSave?: (bytes: Uint8Array<ArrayBuffer>) => Promise<unknown>;
  onUnsavedChange?: (unsaved: boolean) => void;
};
const xlsx: XlsxProps[] = [];
const csv: string[] = [];
/** Each mount of the workbook grid: a remount would drop its unsaved edits. */
let gridMounts = 0;
const { useEffect } = await import('react');
mock.module('../renderers/xlsx/xlsx-renderer', () => ({
  XlsxRenderer: (props: XlsxProps) => {
    xlsx.push(props);
    useEffect(() => {
      gridMounts += 1;
    }, []);
    return null;
  },
}));
mock.module('../renderers/csv/csv-renderer', () => ({
  CsvRenderer: ({ content }: { content: string }) => {
    csv.push(content);
    return null;
  },
}));
const toasts: string[] = [];
mock.module('../../primitives/toast', () => ({
  successToast: () => toasts.push('saved'),
  errorToast: (message: string) => toasts.push(`failed: ${message}`),
}));

const { FileContentRenderer } = await import('./file-content-renderer');
const { FileSourceProvider } = await import('./file-source');

const CSV = 'name,note\n"Doe, Jane",café\n,\n';

function sourceWith(upload: FileSource['upload']): FileSource {
  return {
    id: 'workbook-routing',
    // Text for the CSV only: a workbook is read as bytes.
    useFileContent: (path) => ({
      data: path?.endsWith('.csv') ? { type: 'text', content: CSV } : undefined,
      isLoading: false,
      error: null,
      refetch: async () => undefined,
    }),
    useBinaryBlob: () => ({ blobUrl: 'blob:x', blob: new Blob([new Uint8Array([80, 75, 3, 4])]), isLoading: false, error: null }),
    download: async () => undefined,
    upload,
  };
}

async function open(
  filePath: string,
  props: { editWorkbook?: boolean; readOnly?: boolean } = {},
  upload: FileSource['upload'] = async () => undefined,
) {
  xlsx.length = 0;
  csv.length = 0;
  let view: ReactTestRenderer | null = null;
  await act(async () => {
    view = create(
      <FileSourceProvider value={sourceWith(upload)}>
        <FileContentRenderer filePath={filePath} showHeader={false} {...props} />
      </FileSourceProvider>,
    );
  });
  // The renderers are lazy: let the imports resolve.
  for (let i = 0; i < 5 && xlsx.length === 0 && csv.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  await act(async () => view?.unmount());
  const workbook = xlsx.at(-1);
  return { workbook, table: csv.at(-1), save: workbook?.onSave ?? (() => Promise.reject(new Error('Not editable'))) };
}

const win = new Window();
const globals: Record<string, unknown> = {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
  KeyboardEvent: win.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(async () => {
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe('spreadsheet editing in the file viewer', () => {
  test('an .xlsx opens editable only when the host asks for it', async () => {
    expect((await open('/workspace/out/budget.xlsx', { editWorkbook: true })).workbook?.onSave).toBeFunction();
    expect((await open('/workspace/out/budget.xlsx')).workbook?.onSave).toBeUndefined();
  });

  test('read-only, an .xls and a drive mount file stay read-only with the flag on', async () => {
    expect((await open('/workspace/out/budget.xlsx', { editWorkbook: true, readOnly: true })).workbook?.onSave).toBeUndefined();
    const xls = await open('/workspace/out/legacy.xls', { editWorkbook: true });
    expect(xls.workbook?.fileName).toBe('legacy.xls');
    expect(xls.workbook?.onSave).toBeUndefined();
    expect((await open('/drives/me/budget.xlsx', { editWorkbook: true })).workbook?.onSave).toBeUndefined();
  });

  test('Save hands the grid bytes, unchanged, to the source as an .xlsx', async () => {
    const uploads: Array<{ file: File | Blob; target?: string }> = [];
    toasts.length = 0;
    const { save } = await open('/workspace/out/budget.xlsx', { editWorkbook: true }, async (file, target) => {
      uploads.push({ file, target });
    });
    const bytes = new Uint8Array([80, 75, 3, 4, 0, 255, 128, 10]);
    await save(bytes);
    expect(uploads).toHaveLength(1);
    const file = uploads[0].file as File;
    expect(file.name).toBe('budget.xlsx');
    expect(file.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(uploads[0].target).toBe('/workspace/out');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(toasts).toEqual(['saved']);
  });

  test('a failed save rejects, so the grid keeps its edits unsaved, and says why', async () => {
    toasts.length = 0;
    const { save } = await open('/workspace/out/budget.xlsx', { editWorkbook: true }, async () => {
      throw new Error('disk full');
    });
    await expect(save(new Uint8Array([1]))).rejects.toThrow('disk full');
    expect(toasts).toEqual(['failed: Failed to save: disk full']);
  });

  test('the page switches session while the grid builds its bytes: Save stops, writes nothing, and keeps the edits unsaved', async () => {
    const uploads: string[] = [];
    toasts.length = 0;
    const queryClient = new QueryClient();
    const undoA = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'A', queryClient });
    const { save } = await open('/workspace/out/budget.xlsx', { editWorkbook: true }, async (file) => {
      uploads.push((file as File).name);
    });
    const undoB = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'B', queryClient });
    try {
      await expect(save(new Uint8Array([1]))).rejects.toThrow('You switched sessions');
      expect(uploads).toEqual([]);
      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toStartWith('failed:');
    } finally {
      undoB();
      undoA();
    }
  });

  test('a CSV keeps the CSV viewer with its text intact, flag or not', async () => {
    const opened = await open('/workspace/out/notes.csv', { editWorkbook: true });
    expect(opened.workbook).toBeUndefined();
    expect(opened.table).toBe(CSV);
  });

  test("an agent's write while the grid holds unsaved edits does not replace them; once saved, the newest bytes show", async () => {
    const opened = new Blob([new Uint8Array([80, 75, 3, 4, 1])]);
    const agents = new Blob([new Uint8Array([80, 75, 3, 4, 2])]);
    // One result per version, stable across renders as a query result is; a workbook reads as binary.
    const result = (content: string) => ({ data: { type: 'binary' as const, content }, isLoading: false, error: null, refetch: async () => undefined });
    let file = { blob: opened, read: result('v1') };
    const source: FileSource = {
      id: 'workbook-agent-write',
      useFileContent: () => file.read,
      useBinaryBlob: () => ({ blobUrl: 'blob:x', blob: file.blob, isLoading: false, error: null }),
      download: async () => undefined,
      upload: async () => undefined,
    };
    xlsx.length = 0;
    const tree = () => (
      <FileSourceProvider value={source}>
        <FileContentRenderer filePath="/workspace/out/budget.xlsx" showHeader={false} editWorkbook />
      </FileSourceProvider>
    );
    let view: ReactTestRenderer | null = null;
    await act(async () => {
      view = create(tree());
    });
    for (let i = 0; i < 5 && xlsx.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    const shown = () => xlsx.at(-1)?.blob;
    expect(shown()).toBe(opened);

    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(true));
    file = { blob: agents, read: result('v2') };
    await act(async () => view?.update(tree()));
    expect(shown()).toBe(opened);

    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(false));
    expect(shown()).toBe(agents);
    await act(async () => view?.unmount());
  });

  test("Cmd+S with unsaved workbook edits makes no text write: the grid saves its own bytes", async () => {
    const uploads: Array<File | Blob> = [];
    const result = (content: string) => ({ data: { type: 'binary' as const, content }, isLoading: false, error: null, refetch: async () => undefined });
    let read = result('UEsDBA==');
    const bytes = { blobUrl: 'blob:x', blob: new Blob([new Uint8Array([80, 75, 3, 4])]), isLoading: false, error: null };
    const source: FileSource = {
      id: 'workbook-shortcut',
      useFileContent: () => read,
      useBinaryBlob: () => bytes,
      download: async () => undefined,
      upload: async (file) => void uploads.push(file),
    };
    xlsx.length = 0;
    const tree = () => (
      <FileSourceProvider value={source}>
        <FileContentRenderer filePath="/workspace/out/budget.xlsx" showHeader={false} editWorkbook />
      </FileSourceProvider>
    );
    let view: ReactTestRenderer | null = null;
    await act(async () => {
      view = create(tree());
    });
    for (let i = 0; i < 5 && xlsx.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    // A refresh while clean (the agent's turn end): the viewer's text draft now holds the binary read.
    read = result('UEsDBAI=');
    await act(async () => view?.update(tree()));
    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(true));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true }));
    });
    expect(uploads).toEqual([]);
    await act(async () => view?.unmount());
  });

  test('a read that fails while the grid holds unsaved edits keeps the grid mounted and reports the failure', async () => {
    const opened = new Blob([new Uint8Array([80, 75, 3, 4, 1])]);
    // The bytes come from a real React Query read: a failed background refetch keeps the cached bytes and adds
    // the error, as the live hooks see it.
    let readBytes: () => Promise<Blob> = async () => opened;
    const read = { data: { type: 'binary' as const, content: 'UEsDBAE=' }, isLoading: false, error: null, refetch: async () => undefined };
    const source: FileSource = {
      id: 'workbook-read-error',
      useFileContent: () => read,
      useBinaryBlob: () => {
        const query = useQuery({ queryKey: ['workbook-bytes'], queryFn: () => readBytes(), retry: false });
        return { blobUrl: 'blob:x', blob: query.data ?? null, isLoading: query.isLoading, error: query.error ? query.error.message : null };
      },
      download: async () => undefined,
      upload: async () => undefined,
    };
    const queryClient = new QueryClient();
    xlsx.length = 0;
    toasts.length = 0;
    gridMounts = 0;
    let view: ReactTestRenderer | null = null;
    await act(async () => {
      view = create(
        <QueryClientProvider client={queryClient}>
          <FileSourceProvider value={source}>
            <FileContentRenderer filePath="/workspace/out/budget.xlsx" showHeader={false} editWorkbook />
          </FileSourceProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 5 && xlsx.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(true));
    const rendered = xlsx.length;

    readBytes = async () => {
      throw new Error('read failed');
    };
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['workbook-bytes'] });
    });
    // React Query notifies its observers on the next tick.
    await act(async () => new Promise((r) => setTimeout(r, 10)));
    expect(queryClient.getQueryState(['workbook-bytes'])?.status).toBe('error');
    expect(xlsx.length).toBeGreaterThan(rendered);
    expect(xlsx.at(-1)?.blob).toBe(opened);
    expect(gridMounts).toBe(1);
    expect(toasts).toEqual(['failed: Failed to load file: read failed']);
    await act(async () => view?.unmount());
    queryClient.clear();
  });

  test('Refresh while the grid holds unsaved edits does not remount it; after Save it reloads', async () => {
    const opened = new Blob([new Uint8Array([80, 75, 3, 4, 1])]);
    const read = { data: { type: 'binary' as const, content: 'UEsDBAE=' }, isLoading: false, error: null, refetch: async () => undefined };
    const bytes = { blobUrl: 'blob:x', blob: opened, isLoading: false, error: null };
    const source: FileSource = {
      id: 'workbook-refresh',
      useFileContent: () => read,
      useBinaryBlob: () => bytes,
      download: async () => undefined,
      upload: async () => undefined,
    };
    const tree = (reloadKey: number) => (
      <FileSourceProvider value={source}>
        <FileContentRenderer filePath="/workspace/out/budget.xlsx" showHeader={false} editWorkbook reloadKey={reloadKey} />
      </FileSourceProvider>
    );
    xlsx.length = 0;
    gridMounts = 0;
    let view: ReactTestRenderer | null = null;
    await act(async () => {
      view = create(tree(0));
    });
    for (let i = 0; i < 5 && xlsx.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(true));
    await act(async () => view?.update(tree(1)));
    expect(gridMounts).toBe(1);
    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(false));
    expect(gridMounts).toBe(2);
    await act(async () => view?.unmount());
  });

  test('a saved volume workbook reopens with its saved bytes and can be saved again', async () => {
    const path = '/workspace/out/budget.xlsx';
    const aliasKey = binaryBlobKeys.file('workspace-volume:p1/s1', 'out/budget.xlsx');
    const siblingKey = binaryBlobKeys.file('workspace-volume:p1/s1', '/workspace/out/other.xlsx');
    const otherSessionKey = binaryBlobKeys.file('workspace-volume:p1/s2', path);
    const bytes = (value: number) => new Uint8Array([80, 75, 3, 4, value]);
    let persisted = bytes(1);
    let version = 1;
    let finishWrite = () => {};
    let startWrite = () => {};
    const writing = new Promise<void>((resolve) => { startWrite = resolve; });
    const paused = new Promise<void>((resolve) => { finishWrite = resolve; });
    const saves: Array<string | null> = [];
    configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'test' });
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const volume = '/v1/workspaces/p1/sessions/s1/workspace-volume';
      if (url.pathname === volume) return Response.json({ mount: '/workspace', box: 'stopped', writable: true });
      if (url.pathname !== `${volume}/files/content`) throw new Error(`Unexpected request: ${url.pathname}`);
      if (request.method === 'GET') return new Response(persisted, { headers: { etag: `"v${version}"` } });
      const condition = request.headers.get('if-match');
      saves.push(condition);
      if (condition !== `"v${version}"`) return Response.json({ code: 'file_changed' }, { status: 409 });
      startWrite();
      await paused;
      persisted = new Uint8Array(await request.arrayBuffer());
      return Response.json({ path, size: persisted.length, version: `v${++version}` });
    }, { preconnect: globalThis.fetch.preconnect }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(siblingKey, new Blob([bytes(8)]));
    queryClient.setQueryData(otherSessionKey, new Blob([bytes(9)]));
    function AliasReader() {
      volumeFileSource.useBinaryBlob('out/budget.xlsx');
      return null;
    }
    const undoScope = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
    const tree = (open: boolean) => (
      <QueryClientProvider client={queryClient}>
        <FileSourceProvider value={volumeFileSource}>
          {open && <><FileContentRenderer filePath={path} showHeader={false} editWorkbook /><AliasReader /></>}
        </FileSourceProvider>
      </QueryClientProvider>
    );
    const displayed = async () => {
      const buffer = await xlsx.at(-1)?.blob?.arrayBuffer();
      return buffer && new Uint8Array(buffer);
    };
    let view: ReactTestRenderer | null = null;
    xlsx.length = 0;
    try {
      await act(async () => { view = create(tree(true)); });
      for (let i = 0; i < 10 && !xlsx.at(-1)?.blob; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
      expect(await displayed()).toEqual(bytes(1));
      const save = xlsx.at(-1)?.onSave;
      if (!save) throw new Error('Volume workbook not editable');
      const saving = save(bytes(2));
      // Closing while the save is in flight leaves an inactive query in the cache.
      await act(async () => { await writing; view?.update(tree(false)); });
      await act(async () => { finishWrite(); await saving; });
      const alias = queryClient.getQueryData<Blob>(aliasKey);
      expect(await alias?.arrayBuffer()).toEqual(bytes(2).buffer);
      const reopen = async () => {
        await act(async () => view?.update(tree(false)));
        xlsx.length = 0;
        await act(async () => view?.update(tree(true)));
        expect(await displayed()).toEqual(bytes(2));
      };
      await reopen();
      // Identical bytes can have a new ETag too. A new draft must use it.
      await act(async () => { await xlsx.at(-1)?.onSave?.(bytes(2)); });
      await reopen();
      await act(async () => { await xlsx.at(-1)?.onSave?.(bytes(3)); });
      expect(persisted).toEqual(bytes(3));
      expect(saves).toEqual(['"v1"', '"v2"', '"v3"']);
      expect(queryClient.getQueryState(siblingKey)?.isInvalidated).toBe(false);
      expect(queryClient.getQueryState(otherSessionKey)?.isInvalidated).toBe(false);
    } finally {
      finishWrite();
      await act(async () => view?.unmount());
      undoScope();
      queryClient.clear();
      fetch.mockRestore();
    }
  });

  test('a dirty grid saves on the version of the bytes it was opened from, even after a newer read arrived', async () => {
    const v1 = new Blob([new Uint8Array([80, 75, 3, 4, 1])]);
    const v2 = new Blob([new Uint8Array([80, 75, 3, 4, 2])]);
    const versions = new Map<Blob, string>([[v1, '"v1"'], [v2, '"v2"']]);
    let current = v1;
    const saves: Array<string | undefined> = [];
    const source: FileSource = {
      ...sourceWith(async () => undefined),
      useBinaryBlob: () => ({ blobUrl: 'blob:x', blob: current, isLoading: false, error: null }),
      save: async (_path, _file, revision) => {
        saves.push(revision);
      },
      versionOf: (blob) => versions.get(blob),
    };
    xlsx.length = 0;
    let view: ReactTestRenderer | null = null;
    const tree = () => (
      <FileSourceProvider value={source}>
        <FileContentRenderer filePath="/workspace/out/budget.xlsx" showHeader={false} editWorkbook />
      </FileSourceProvider>
    );
    await act(async () => {
      view = create(tree());
    });
    for (let i = 0; i < 5 && xlsx.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    // The grid has unsaved edits; then a background read brings a newer version of the file.
    await act(async () => xlsx.at(-1)?.onUnsavedChange?.(true));
    current = v2;
    await act(async () => view?.update(tree()));
    expect(xlsx.at(-1)?.blob).toBe(v1);
    await act(async () => {
      await xlsx.at(-1)?.onSave?.(new Uint8Array([9]));
    });
    await act(async () => view?.unmount());
    expect(saves).toEqual(['"v1"']);
  });

  test('two saves of the same draft: the second names the version the first wrote, never a false conflict with itself', async () => {
    const v1 = new Blob([new Uint8Array([80, 75, 3, 4, 1])]);
    const saves: Array<string | undefined> = [];
    let written = 1;
    const source: FileSource = {
      ...sourceWith(async () => undefined),
      useBinaryBlob: () => ({ blobUrl: 'blob:x', blob: v1, isLoading: false, error: null }),
      save: async (_path, _file, revision) => {
        saves.push(revision);
        written += 1;
        return { revision: `"v${written}"` };
      },
      versionOf: (blob) => (blob === v1 ? '"v1"' : undefined),
    };
    xlsx.length = 0;
    let view: ReactTestRenderer | null = null;
    await act(async () => {
      view = create(
        <FileSourceProvider value={source}>
          <FileContentRenderer filePath="/workspace/out/budget.xlsx" showHeader={false} editWorkbook />
        </FileSourceProvider>,
      );
    });
    for (let i = 0; i < 5 && xlsx.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    for (const edit of [1, 2]) {
      await act(async () => xlsx.at(-1)?.onUnsavedChange?.(true));
      await act(async () => {
        await xlsx.at(-1)?.onSave?.(new Uint8Array([edit]));
      });
      await act(async () => xlsx.at(-1)?.onUnsavedChange?.(false));
    }
    await act(async () => view?.unmount());
    expect(saves).toEqual(['"v1"', '"v2"']);
  });
});
