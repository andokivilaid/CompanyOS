/**
 * An explorer write goes to the session open when the person acted, never to
 * the one the page shows by the time the write starts.
 *
 * TanStack's mutation lifecycle awaits before it runs the write: the cache's
 * `onMutate`, and Rename's own `onMutate`, which awaits the cancel of the
 * folder's listing. A switch to session B during those awaits retargeted the
 * write: Rename in A posted B's workspace-volume move with A's paths and
 * renamed B's same-named file.
 *
 * Real hooks, TanStack lifecycle, scope, file client and volume adapter; only
 * the SDK's workspace-volume HTTP calls are synthetic.
 */
import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type Box = 'stopped' | 'running';
const boxes: Record<string, Box> = {};
/** Every volume request: `<session> <op> <paths>`. */
const calls: string[] = [];

const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getWorkspaceVolume: async (_p: string, session: string) => {
    const box = boxes[session] ?? 'stopped';
    return { name: `kws-${session}`, region: null, mount: '/workspace', box, writable: box === 'stopped' };
  },
  moveWorkspaceVolumeFile: async (_p: string, session: string, from: string, to: string) => void calls.push(`${session} move ${from} ${to}`),
  deleteWorkspaceVolumeFile: async (_p: string, session: string, path: string) => void calls.push(`${session} delete ${path}`),
  makeWorkspaceVolumeFolder: async (_p: string, session: string, path: string) => void calls.push(`${session} mkdir ${path}`),
  readWorkspaceVolumeFile: async (_p: string, session: string, path: string) => {
    calls.push(`${session} read ${path}`);
    return { blob: new Blob([`bytes of ${session}`]), version: '"v1"' };
  },
  writeWorkspaceVolumeFile: async (_p: string, session: string, path: string, body: Blob) => {
    calls.push(`${session} write ${path}`);
    return { path, size: body.size, version: 'v2' };
  },
  renameFile: async (from: string, to: string) => void calls.push(`box rename ${from} ${to}`),
}));

const { FilesScopeChangedError, setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
const { missingFileSuppressed, noteMissingFileRead } = await import('../../../internal/files/file-read-retry');
const { useFileCopy, useFileCreate, useFileDelete, useFileMkdir, useFileRename, useFileUpload } = await import('./use-file-mutations');

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const win = new Window();
for (const key of ['window', 'document'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? win : win.document });
}

const undos: Array<() => void> = [];
const roots: ReactTestRenderer[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  while (undos.length) undos.pop()?.();
  calls.length = 0;
});

function openSession(queryClient: QueryClient, session: string, box: Box = 'stopped') {
  boxes[session] = box;
  undos.push(setSessionDriveFilesScope({ projectId: 'p1', sessionId: session, queryClient }));
}

const hooks = { useFileCopy, useFileCreate, useFileDelete, useFileMkdir, useFileRename, useFileUpload };
type Hooks = { [K in keyof typeof hooks]: ReturnType<(typeof hooks)[K]> };

/** The explorer's mutations, rendered under `queryClient`. */
function renderMutations(queryClient: QueryClient): () => Hooks {
  let latest: Hooks | null = null;
  function Probe() {
    latest = {
      useFileCopy: useFileCopy(),
      useFileCreate: useFileCreate(),
      useFileDelete: useFileDelete(),
      useFileMkdir: useFileMkdir(),
      useFileRename: useFileRename(),
      useFileUpload: useFileUpload(),
    };
    return null;
  }
  act(() => {
    roots.push(create(<QueryClientProvider client={queryClient}><Probe /></QueryClientProvider>));
  });
  return () => {
    if (!latest) throw new Error('not rendered');
    return latest;
  };
}

/** A client whose mutation lifecycle switches the page to session B at its first await (the cache's onMutate). */
function clientSwitchingAtFirstAwait(boxOfB: Box = 'stopped'): QueryClient {
  const queryClient: QueryClient = new QueryClient({
    mutationCache: new MutationCache({
      onMutate: async () => openSession(queryClient, 'B', boxOfB),
    }),
  });
  return queryClient;
}

describe('an explorer write stays on the session open when the person acted', () => {
  test('Rename in A, the page switches to B while onMutate awaits the listing cancel: A’s file moves, B is untouched, A’s cache settles', async () => {
    const queryClient = new QueryClient();
    openSession(queryClient, 'A');
    boxes.B = 'stopped';
    const cancel = queryClient.cancelQueries.bind(queryClient);
    queryClient.cancelQueries = (async (...args: Parameters<QueryClient['cancelQueries']>) => {
      openSession(queryClient, 'B');
      return cancel(...args);
    }) as QueryClient['cancelQueries'];
    const mutations = renderMutations(queryClient);
    // A's viewer read the target before it existed: the rename must clear that miss in A's cache scope.
    noteMissingFileRead('workspace-volume:p1/A', '/workspace/final.txt', new realSdk.ApiError('gone', { status: 404, code: 'not_found' }));

    await act(async () => void (await mutations().useFileRename.mutateAsync({ from: '/workspace/report.txt', to: '/workspace/final.txt' })));

    expect(calls).toEqual(['A move /workspace/report.txt /workspace/final.txt']);
    expect(missingFileSuppressed('workspace-volume:p1/A', '/workspace/final.txt')).toBe(false);
  });

  test('every write the explorer makes, the page switched to B at the lifecycle’s first await: each lands in A', async () => {
    const queryClient = clientSwitchingAtFirstAwait();
    const mutations = renderMutations(queryClient);
    const run = async (write: (m: Hooks) => Promise<unknown>) => {
      act(() => openSession(queryClient, 'A'));
      await act(async () => void (await write(mutations())));
    };

    await run((m) => m.useFileRename.mutateAsync({ from: '/workspace/a.txt', to: '/workspace/b.txt' }));
    await run((m) => m.useFileDelete.mutateAsync({ filePath: '/workspace/a.txt' }));
    await run((m) => m.useFileMkdir.mutateAsync({ dirPath: '/workspace/new' }));
    await run((m) => m.useFileCreate.mutateAsync({ filePath: '/workspace/new.md' }));
    await run((m) => m.useFileCopy.mutateAsync({ sourcePath: '/workspace/a.md', destPath: '/workspace/a copy.md' }));
    await run((m) => m.useFileUpload.mutateAsync({ file: new File(['x'], 'up.txt'), targetPath: '/workspace' }));

    expect(calls).toEqual([
      'A move /workspace/a.txt /workspace/b.txt',
      'A delete /workspace/a.txt',
      'A mkdir /workspace/new',
      'A write /workspace/new.md',
      'A read /workspace/a.md',
      'A write /workspace/a copy.md',
      'A write /workspace/up.txt',
    ]);
  });

  test('several copies started in A keep writing to A after the page switches to B', async () => {
    const queryClient = new QueryClient();
    openSession(queryClient, 'A');
    const mutations = renderMutations(queryClient);
    const startedInA = mutations();

    await act(async () => void (await startedInA.useFileCopy.mutateAsync({ sourcePath: '/workspace/a.md', destPath: '/workspace/a (copy).md' })));
    act(() => openSession(queryClient, 'B'));
    await act(async () => void (await startedInA.useFileCopy.mutateAsync({ sourcePath: '/workspace/b.md', destPath: '/workspace/b (copy).md' })));
    // A new action on the page that now shows B goes to B.
    await act(async () => void (await mutations().useFileDelete.mutateAsync({ filePath: '/workspace/old.md' })));

    expect(calls).toEqual([
      'A read /workspace/a.md',
      'A write /workspace/a (copy).md',
      'A read /workspace/b.md',
      'A write /workspace/b (copy).md',
      'B delete /workspace/old.md',
    ]);
  });

  test('A runs, so its rename would go through the box, which now is B’s: it stops, nothing changes anywhere', async () => {
    const queryClient = clientSwitchingAtFirstAwait('running');
    const mutations = renderMutations(queryClient);
    openSession(queryClient, 'A', 'running');

    let failure: unknown;
    await act(async () => {
      failure = await mutations().useFileRename.mutateAsync({ from: '/workspace/a.txt', to: '/workspace/b.txt' }).catch((e: unknown) => e);
    });

    expect(failure).toBeInstanceOf(FilesScopeChangedError);
    expect(calls).toEqual([]);
  });

  test('no switch: the write goes to the open session, as before', async () => {
    const queryClient = new QueryClient();
    openSession(queryClient, 'A');
    const mutations = renderMutations(queryClient);

    await act(async () => void (await mutations().useFileRename.mutateAsync({ from: '/workspace/a.txt', to: '/workspace/b.txt' })));

    expect(calls).toEqual(['A move /workspace/a.txt /workspace/b.txt']);
  });
});
