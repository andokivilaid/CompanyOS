/**
 * The search palette searches again when the open session changes. It re-ran
 * only when the runtime URL changed, which two sessions can share, so after a
 * switch it kept showing the first session's files.
 */
import { configureKortix } from '@kortix/sdk';
import { afterEach, expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const searched: string[] = [];
const { sessionFilesScope, setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
const entry = (path: string) => ({ path, name: path.split('/').pop() ?? path, isDir: false });
mock.module('../search/workspace-search-service', () => ({
  searchWorkspaceFileEntries: async (query: string) => {
    const session = sessionFilesScope()?.sessionId ?? '-';
    searched.push(`${session} ${query}`);
    return [entry(`/workspace/${query}-${session}.txt`)];
  },
  searchWorkspaceFilePaths: async () => [],
}));
const { useWorkspaceSearch } = await import('./use-workspace-search');
const { QueryClient } = await import('@tanstack/react-query');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | null = null;
/** Lets the debounce settle until `done` holds, at most ~1 s. */
async function settle(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}
afterEach(() => {
  act(() => root?.unmount());
  searched.length = 0;
});

test('switching from session A to B on one runtime searches B again', async () => {
  // Self-hosted, no runtime bound: both sessions resolve the default sandbox's URL.
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: false, sandboxId: 'kortix-sandbox' });
  const queryClient = new QueryClient();
  const seen: Array<string | undefined> = [];
  function Probe() {
    seen.push(useWorkspaceSearch('report', { debounceMs: 0 }).results[0]?.path);
    return null;
  }
  let undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'A', queryClient });
  await act(async () => {
    root = create(<Probe />);
  });
  await settle(() => seen.at(-1) === '/workspace/report-A.txt');
  undo();
  undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'B', queryClient });
  await settle(() => seen.at(-1) === '/workspace/report-B.txt');
  undo();
  expect(searched).toEqual(['A report', 'B report']);
  expect(seen.at(-1)).toBe('/workspace/report-B.txt');
});
