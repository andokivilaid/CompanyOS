/**
 * The workspace file queries are cached under the open session whose workspace
 * the file client reads, else under the runtime. Keyed by the runtime first,
 * every session shared one scope (the empty one, or the default sandbox URL a
 * self-hosted deployment resolves with no runtime bound, or a stale runtime),
 * and opening session B showed session A's cached bytes for the same path
 * without reading B.
 */
import { configureKortix } from '@kortix/sdk';
import { useRuntimeStore } from '@kortix/sdk/react';
import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const reads: string[] = [];
const { sessionFilesScope, setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
mock.module('../../../internal/files/runtime-files', () => ({
  readFile: async (path: string) => {
    const session = sessionFilesScope()?.sessionId ?? '-';
    reads.push(`${session} ${path}`);
    return { type: 'text', content: `bytes of ${session}` };
  },
}));
const { useFileContent } = await import('./use-file-content');
const { filesScopeKey } = await import('./use-files-scope');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | null = null;
/** Lets queries settle until `done` holds, at most ~1 s: a fixed short wait lost the race under load. */
async function settle(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}
afterEach(() => {
  act(() => root?.unmount());
  reads.length = 0;
});

// The SDK's own runtime resolution, no runtime bound: cloud resolves none, self-host its default sandbox.
test.each([
  ['cloud', { billingEnabled: true }, ''],
  ['self-hosted', { billingEnabled: false, sandboxId: 'kortix-sandbox' }, 'http://api.test/v1/p/kortix-sandbox/8000'],
])('%s: switching from session A to B reads B, never answers with A’s cached bytes', async (_, config, runtime) => {
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', ...config });
  expect(useRuntimeStore.getState().getActiveServerUrl()).toBe(runtime);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const seen: Array<string | undefined> = [];
  function Probe() {
    const { data } = useFileContent('/workspace/notes.md');
    seen.push(data?.content);
    return null;
  }
  let undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'A', queryClient });
  await act(async () => {
    root = create(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await settle(() => seen.at(-1) === 'bytes of A');
  undo();
  undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'B', queryClient });
  await settle(() => seen.at(-1) === 'bytes of B');
  undo();
  expect(reads).toEqual(['A /workspace/notes.md', 'B /workspace/notes.md']);
  expect(seen.filter(Boolean).at(-1)).toBe('bytes of B');
});

test('outside a session the scope is the runtime, so runtime-keyed reads and invalidations still match', () => {
  expect(filesScopeKey('https://runtime-1', '')).toBe('https://runtime-1');
  expect(filesScopeKey('', '')).toBe('');
  expect(filesScopeKey('https://runtime-1', 'p1/A')).toBe(filesScopeKey('', 'p1/A'));
  expect(filesScopeKey('https://runtime-1', 'p1/A')).not.toBe(filesScopeKey('https://runtime-1', 'p1/B'));
});
