import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { setSessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { volumeFileSource, workspaceFileSource } from '../runtime/file-source';
import type { FileSource } from './file-source';

/**
 * A stopped session's SQLite file, edited in the file viewer (KRTX-5763): the real FileContentRenderer, the
 * production volume source, the real SqliteRenderer on real sql.js. Only HTTP storage and the grid are synthetic.
 * A background read while the database holds unsaved edits must neither reload it nor move its save condition.
 * A database opened from the running computer's source (the side panel's while it runs) and saved after it stopped
 * saves over the file on the version it read: never a suffixed copy beside it.
 */
const host = (tag: string) =>
  function Collaborator({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(tag, props, children);
  };
mock.module('../../i18n', () => ({
  useTranslations: () => Object.assign((key: string) => key, { raw: (key: string) => key }),
}));
const Grid = host('grid');
mock.module('ag-grid-react', () => ({ AgGridReact: Grid }));
mock.module('../../hooks/use-is-dark', () => ({ useIsDark: () => false }));
const toasts: string[] = [];
mock.module('../../primitives/toast', () => ({
  successToast: (message: string) => toasts.push(`ok: ${message}`),
  errorToast: (message: string) => toasts.push(`failed: ${message}`),
}));
const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm') });
mock.module('sql.js', () => ({ default: async () => SQL }));

const { FileContentRenderer } = await import('./file-content-renderer');
const { FileSourceProvider } = await import('./file-source');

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

const PATH = '/workspace/notes.sqlite';

function database(label: string): Uint8Array<ArrayBuffer> {
  const db = new SQL.Database();
  db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO notes VALUES (1, '${label}');`);
  const bytes = db.export();
  db.close();
  return new Uint8Array(bytes);
}

function label(bytes: Uint8Array): unknown {
  const db = new SQL.Database(bytes);
  const value = db.exec('SELECT label FROM notes WHERE id = 1')[0]?.values[0]?.[0];
  db.close();
  return value;
}

async function settle(until: () => boolean, ticks = 100) {
  for (let i = 0; i < ticks && !until(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

/**
 * A session whose volume serves one SQLite file at `"v<version>"`; a write must name the current version. `box` is
 * what the volume says of the computer. A write that may not overwrite lands beside the file (`copies`), as an
 * upload does.
 */
function volume() {
  const state = { persisted: database('original'), version: 1, reads: 0, box: 'stopped' };
  const writes: Array<{ ifMatch: string | null; label: unknown; status: number }> = [];
  const copies: string[] = [];
  let pending: Uint8Array<ArrayBuffer> | null = null;
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'test', sandboxId: 'sbx' });
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const base = '/v1/workspaces/p1/sessions/s1/workspace-volume';
    if (url.pathname === base) return Response.json({ mount: '/workspace', box: state.box, writable: state.box !== 'running' });
    if (url.pathname.startsWith('/v1/p/')) {
      // The running computer's daemon writes the file atomically (an upload, then a rename onto the path); the
      // volume then holds it at a new version (the API commits a running computer's writes before a read).
      if (url.pathname.endsWith('/file/upload')) {
        const part = (await request.formData()).get('file');
        if (!(part instanceof Blob)) throw new Error('An upload without a file');
        pending = new Uint8Array(await part.arrayBuffer());
        return Response.json([{ path: '/workspace/.notes.sqlite.kortix-write', size: pending.length }]);
      }
      if (url.pathname.endsWith('/file/rename') && pending) {
        state.persisted = pending;
        state.version += 1;
        pending = null;
      }
      return Response.json(true);
    }
    if (url.pathname !== `${base}/files/content`) throw new Error(`Unexpected request: ${url}`);
    if (request.method === 'PUT' && url.searchParams.get('overwrite') === 'false') {
      if (url.searchParams.get('path') === PATH) return Response.json({ error: 'A file exists at this path', code: 'path_exists' }, { status: 409 });
      copies.push(url.searchParams.get('path') ?? '');
      return Response.json({ path: url.searchParams.get('path'), size: 1, version: 'v1' });
    }
    if (url.searchParams.get('path') !== PATH) throw new Error(`Unexpected request: ${url}`);
    if (request.method === 'GET') {
      state.reads += 1;
      return new Response(state.persisted.slice(), { headers: { etag: `"v${state.version}"` } });
    }
    const ifMatch = request.headers.get('if-match');
    const body = new Uint8Array(await request.arrayBuffer());
    if (ifMatch !== `"v${state.version}"`) {
      writes.push({ ifMatch, label: label(body), status: 409 });
      return Response.json({ error: 'The file changed since it was read', code: 'file_changed' }, { status: 409 });
    }
    writes.push({ ifMatch, label: label(body), status: 200 });
    state.persisted = body;
    return Response.json({ path: PATH, size: body.length, version: `v${++state.version}` });
  }, { preconnect: globalThis.fetch.preconnect }));
  return { state, writes, copies, restore: () => fetch.mockRestore() };
}

async function openViewer(source: FileSource = volumeFileSource) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const undoScope = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  let view: ReactTestRenderer | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={queryClient}>
        <FileSourceProvider value={source}>
          <FileContentRenderer filePath={PATH} showHeader={false} />
        </FileSourceProvider>
      </QueryClientProvider>,
    );
  });
  const root = () => {
    if (!view) throw new Error('Viewer not mounted');
    return view.root;
  };
  const grid = () => root().findAllByType(Grid);
  await settle(() => grid().length > 0);
  const button = (text: string) => {
    const found = root().findAll((node) => node.type === 'button' && (node.children.includes(text) || node.props.title === text));
    if (!found[0]) throw new Error(`Missing button ${text}`);
    return found[0];
  };
  return {
    queryClient,
    rows: (): unknown => grid()[0]?.props.rowData,
    /** Run a mutation in the Query tab: the database now holds unsaved edits. */
    edit: async (sql: string) => {
      await act(async () => button('Query').props.onClick());
      await act(async () => root().findByType('textarea').props.onChange({ target: { value: sql } }));
      await act(async () => button('i18nComplete.text00d60e31a4e6').props.onClick());
      await act(async () => button('Data').props.onClick());
    },
    /** A background read of every open file (a turn end, the volume state refresh). */
    refetch: async () => {
      await act(async () => {
        await queryClient.refetchQueries();
      });
      await settle(() => false, 10);
    },
    discard: async () => {
      await act(async () => button('componentsFileRenderersSqliteRenderer.line806JsxAttrTitleDiscardChanges').props.onClick());
    },
    settle,
    cmdS: async () => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true }));
      });
      await settle(() => false, 10);
    },
    close: async () => {
      await act(async () => view?.unmount());
      undoScope();
      queryClient.clear();
    },
  };
}

describe('a stopped session SQLite file with unsaved edits', () => {
  test.each([
    ['the same bytes at a new version', () => database('original')],
    ['newer bytes (another writer)', () => database('agent')],
  ])('a background read of %s keeps the edits and their condition: Save conflicts, never overwrites', async (_case, next) => {
    const storage = volume();
    const viewer = await openViewer();
    try {
      expect(viewer.rows()).toEqual([{ id: 1, label: 'original' }]);
      await viewer.edit("UPDATE notes SET label = 'edited' WHERE id = 1");
      expect(viewer.rows()).toEqual([{ id: 1, label: 'edited' }]);

      storage.state.persisted = next();
      storage.state.version = 2;
      const readsBefore = storage.state.reads;
      await viewer.refetch();
      expect(storage.state.reads).toBeGreaterThan(readsBefore);
      // The database in memory still holds the person's edit.
      expect(viewer.rows()).toEqual([{ id: 1, label: 'edited' }]);

      toasts.length = 0;
      await viewer.cmdS();
      // The save exports the edit and names the version the edit was made on: the newer file is refused, not overwritten.
      expect(storage.writes).toEqual([{ ifMatch: '"v1"', label: 'edited', status: 409 }]);
      expect(label(storage.state.persisted)).toBe(label(next()));
      expect(toasts.some((t) => t.startsWith('failed:'))).toBe(true);
      expect(viewer.rows()).toEqual([{ id: 1, label: 'edited' }]);

      // Discard drops the edits and shows the file as it is now.
      await viewer.discard();
      await viewer.settle(() => JSON.stringify(viewer.rows()) === JSON.stringify([{ id: 1, label: label(next()) }]));
      expect(viewer.rows()).toEqual([{ id: 1, label: label(next()) }]);
    } finally {
      await viewer.close();
      storage.restore();
    }
  });

  test('without a newer read, Save writes the edit on its version and the viewer then shows the saved file', async () => {
    const storage = volume();
    const viewer = await openViewer();
    try {
      await viewer.edit("UPDATE notes SET label = 'edited' WHERE id = 1");
      await viewer.cmdS();
      expect(storage.writes).toEqual([{ ifMatch: '"v1"', label: 'edited', status: 200 }]);
      expect(viewer.rows()).toEqual([{ id: 1, label: 'edited' }]);
      // A second edit of the reloaded database saves on the version the first save wrote.
      await viewer.edit("UPDATE notes SET label = 'again' WHERE id = 1");
      await viewer.cmdS();
      expect(storage.writes.at(-1)).toEqual({ ifMatch: '"v2"', label: 'again', status: 200 });
    } finally {
      await viewer.close();
      storage.restore();
    }
  });

  test('a background read of a clean database shows the newer file', async () => {
    const storage = volume();
    const viewer = await openViewer();
    try {
      storage.state.persisted = database('agent');
      storage.state.version = 2;
      await viewer.refetch();
      await settle(() => JSON.stringify(viewer.rows()).includes('agent'));
      expect(viewer.rows()).toEqual([{ id: 1, label: 'agent' }]);
    } finally {
      await viewer.close();
      storage.restore();
    }
  });
});

describe('a SQLite file opened while the computer ran, saved after it stopped', () => {
  test('another writer saved meanwhile: Save is refused on the version it read, the edits stay, no copy is written', async () => {
    const storage = volume();
    storage.state.box = 'running';
    const viewer = await openViewer(workspaceFileSource);
    try {
      expect(viewer.rows()).toEqual([{ id: 1, label: 'original' }]);
      await viewer.edit("UPDATE notes SET label = 'edited' WHERE id = 1");
      storage.state.box = 'stopped';
      storage.state.persisted = database('agent');
      storage.state.version = 2;
      await viewer.refetch();

      toasts.length = 0;
      await viewer.cmdS();
      expect(storage.writes).toEqual([{ ifMatch: '"v1"', label: 'edited', status: 409 }]);
      expect(storage.copies).toEqual([]);
      expect(label(storage.state.persisted)).toBe('agent');
      expect(toasts.some((t) => t.startsWith('failed:'))).toBe(true);
      expect(viewer.rows()).toEqual([{ id: 1, label: 'edited' }]);
    } finally {
      await viewer.close();
      storage.restore();
    }
  });

  test('nothing newer: Save writes over the file on its version, and the next Save on the version it wrote', async () => {
    const storage = volume();
    storage.state.box = 'running';
    const viewer = await openViewer(workspaceFileSource);
    try {
      await viewer.edit("UPDATE notes SET label = 'edited' WHERE id = 1");
      storage.state.box = 'stopped';
      await viewer.refetch();
      toasts.length = 0;
      await viewer.cmdS();
      expect(storage.writes).toEqual([{ ifMatch: '"v1"', label: 'edited', status: 200 }]);
      expect(storage.copies).toEqual([]);
      expect(toasts.some((t) => t.startsWith('ok:'))).toBe(true);
      await viewer.edit("UPDATE notes SET label = 'again' WHERE id = 1");
      await viewer.cmdS();
      expect(storage.writes.at(-1)).toEqual({ ifMatch: '"v2"', label: 'again', status: 200 });
      expect(label(storage.state.persisted)).toBe('again');
    } finally {
      await viewer.close();
      storage.restore();
    }
  });

  test('saved through the running computer first: the next Save, after it stopped, names the version that save wrote', async () => {
    const storage = volume();
    storage.state.box = 'running';
    const viewer = await openViewer(workspaceFileSource);
    try {
      await viewer.edit("UPDATE notes SET label = 'first' WHERE id = 1");
      await viewer.cmdS();
      expect(label(storage.state.persisted)).toBe('first');
      expect(storage.writes).toEqual([]);
      await viewer.settle(() => JSON.stringify(viewer.rows()).includes('first'));
      await viewer.edit("UPDATE notes SET label = 'second' WHERE id = 1");
      storage.state.box = 'stopped';
      await viewer.refetch();
      toasts.length = 0;
      await viewer.cmdS();
      expect(storage.writes).toEqual([{ ifMatch: '"v2"', label: 'second', status: 200 }]);
      expect(toasts.some((t) => t.startsWith('ok:'))).toBe(true);
    } finally {
      await viewer.close();
      storage.restore();
    }
  });
});
