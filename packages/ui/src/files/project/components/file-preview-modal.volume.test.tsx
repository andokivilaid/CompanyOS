import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { setSessionDriveFilesScope } from '../../../internal/files/session-drive-files';

/**
 * The Files panel's preview of a session whose /workspace is its Workspace Volume (KRTX-5763): the real explorer
 * preview, the sandbox explorer source, the production volume source, the real SqliteRenderer on real sql.js. Only
 * HTTP storage and the grid are synthetic. A computer that starts while the database holds unsaved edits swaps the
 * explorer's source (volume → box); the preview keeps the source the edits were opened from until they are saved or
 * discarded, so it neither remounts nor reloads them away. While the computer runs the explorer shows a database
 * read-only, so no draft opened then outlives a stop (the side panel's can: file-content-renderer.sqlite.test.tsx).
 */
const host = (tag: string) =>
  function Collaborator({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(tag, props, children);
  };
const realI18n = await import('../../../i18n');
mock.module('../../../i18n', () => ({
  ...realI18n,
  useTranslations: () => Object.assign((key: string) => key, { raw: (key: string) => key }),
}));
const Grid = host('grid');
mock.module('ag-grid-react', () => ({ AgGridReact: Grid }));
mock.module('../../../hooks/use-is-dark', () => ({ useIsDark: () => false }));
const toasts: string[] = [];
const realToast = await import('../../../primitives/toast');
mock.module('../../../primitives/toast', () => ({
  ...realToast,
  successToast: (message: string) => toasts.push(`ok: ${message}`),
  errorToast: (message: string) => toasts.push(`failed: ${message}`),
}));
const initSqlJs = (await import('sql.js')).default;
const SQL = await initSqlJs({ locateFile: () => require.resolve('sql.js/dist/sql-wasm.wasm') });
mock.module('sql.js', () => ({ default: async () => SQL }));

const permissions = await import('../../../internal/lib/use-project-can');
mock.module('../../../internal/lib/use-project-can', () => ({ ...permissions, useProjectCan: () => ({ allowed: true, isLoading: false }) }));
const { ExplorerFilePreview } = await import('./file-preview-modal');
const { useFilesStore } = await import('../../../internal/stores/files-store');
const { FileExplorerSourceProvider } = await import('../explorer-source');
const { sandboxExplorerSource } = await import('../../runtime/sandbox-explorer-source');
const { SessionIdsProvider } = await import('../../../providers/session-ids');
const { ProjectFilesProvider } = await import('../context');
const { useRuntimeConnectionStore } = await import('@kortix/sdk/react');
const { FileSourceProvider } = await import('../../viewer');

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
let box = 'stopped';

function database(label: string): Uint8Array<ArrayBuffer> {
  const db = new SQL.Database();
  db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO notes VALUES (1, '${label}');`);
  const bytes = db.export();
  db.close();
  return new Uint8Array(bytes);
}

async function settle(until: () => boolean, ticks = 100) {
  for (let i = 0; i < ticks && !until(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

/** A session whose volume serves one SQLite file; `box` is what the volume says of the computer. `writes` records each write. */
function volume() {
  const persisted = database('original');
  const writes: string[] = [];
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'test' });
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const base = '/v1/workspaces/p1/sessions/s1/workspace-volume';
    if (url.pathname === base) return Response.json({ mount: '/workspace', box, writable: box !== 'running' });
    if (request.method !== 'GET') {
      writes.push(`${request.method} ${url.pathname}`);
      return Response.json({});
    }
    if (url.pathname === `${base}/files/content` && url.searchParams.get('path') === PATH) return new Response(persisted.slice(), { headers: { etag: '"v1"' } });
    throw new Error(`Unexpected request: ${url}`);
  }, { preconnect: globalThis.fetch.preconnect }));
  return { writes, restore: () => fetch.mockRestore() };
}

async function openViewer() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const undoScope = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  useFilesStore.getState().openFile(PATH);
  let view: ReactTestRenderer | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={queryClient}>
        <SessionIdsProvider projectId="p1" sessionId="s1">
          <ProjectFilesProvider value={{ projectId: 'p1', ref: 's1' }}>
            <FileExplorerSourceProvider value={sandboxExplorerSource}>
              <ExplorerFilePreview embedded />
            </FileExplorerSourceProvider>
          </ProjectFilesProvider>
        </SessionIdsProvider>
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
    /** The id of the source the viewer reads and saves through. */
    source: (): unknown => root().findByType(FileSourceProvider).props.value.id,
    /** Run a mutation in the Query tab: the database now holds unsaved edits. */
    edit: async (sql: string) => {
      await act(async () => button('Query').props.onClick());
      await act(async () => root().findByType('textarea').props.onChange({ target: { value: sql } }));
      await act(async () => button('i18nComplete.text00d60e31a4e6').props.onClick());
      await act(async () => button('Data').props.onClick());
    },
    discard: async () => {
      await act(async () => button('componentsFileRenderersSqliteRenderer.line806JsxAttrTitleDiscardChanges').props.onClick());
    },
    save: async () => {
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

test('a computer that starts while the database holds unsaved edits keeps them; once discarded, the viewer follows the running computer', async () => {
  useRuntimeConnectionStore.setState({ status: 'connected', healthy: true, parked: false });
  box = 'stopped';
  const storage = volume();
  const viewer = await openViewer();
  try {
    expect(viewer.rows()).toEqual([{ id: 1, label: 'original' }]);
    await viewer.edit("UPDATE notes SET label = 'edited' WHERE id = 1");
    box = 'running';
    await act(async () => {
      await viewer.queryClient.refetchQueries({ queryKey: ['workspace-volume'] });
    });
    await settle(() => false, 30);
    expect(viewer.rows()).toEqual([{ id: 1, label: 'edited' }]);
    expect(viewer.source()).toBe('sandbox-workspace-volume');

    await viewer.discard();
    await settle(() => viewer.source() === 'sandbox-workspace');
    expect(viewer.source()).toBe('sandbox-workspace');
  } finally {
    await viewer.close();
    storage.restore();
  }
});

test('a database opened while the computer runs is read-only here: no draft outlives a stop, Save writes nothing', async () => {
  useRuntimeConnectionStore.setState({ status: 'connected', healthy: true, parked: false });
  box = 'running';
  const storage = volume();
  const viewer = await openViewer();
  try {
    expect(viewer.source()).toBe('sandbox-workspace');
    await viewer.edit("UPDATE notes SET label = 'edited' WHERE id = 1");
    expect(viewer.rows()).toEqual([{ id: 1, label: 'original' }]);
    box = 'stopped';
    await act(async () => {
      await viewer.queryClient.refetchQueries({ queryKey: ['workspace-volume'] });
    });
    await settle(() => viewer.source() === 'sandbox-workspace-volume');
    expect(viewer.source()).toBe('sandbox-workspace-volume');
    await viewer.save();
    expect(storage.writes).toEqual([]);
  } finally {
    await viewer.close();
    storage.restore();
  }
});
