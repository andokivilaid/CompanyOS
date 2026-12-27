/**
 * The `@` menu's computer rows are cached under the open session, else the
 * runtime. Keyed by the runtime alone, a composer that stays mounted across a
 * switch to another session on the same runtime kept showing the first
 * session's files and never searched the second.
 */
import { configureKortix } from '@kortix/sdk';
import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const searched: string[] = [];
const { sessionFilesScope, setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
mock.module('../../../files/runtime', () => ({
  searchWorkspaceFiles: async (query: string) => {
    const session = sessionFilesScope()?.sessionId ?? '-';
    searched.push(`${session} ${query}`);
    return [`/workspace/${query}-${session}.txt`];
  },
}));
const { useFileSearch } = await import('./use-file-search');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | null = null;
/** Lets the debounce and queries settle until `done` holds, at most ~2 s. */
async function settle(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}
afterEach(() => {
  act(() => root?.unmount());
  searched.length = 0;
});

test('a mounted composer switched from session A to B on one runtime lists B’s files', async () => {
  // Self-hosted, no runtime bound: both sessions resolve the default sandbox's URL.
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: false, sandboxId: 'kortix-sandbox' });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const seen: Array<string | undefined> = [];
  function Probe() {
    seen.push(useFileSearch('report', true).files[0]);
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
  await settle(() => seen.at(-1) === '/workspace/report-A.txt');
  undo();
  undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 'B', queryClient });
  await settle(() => seen.at(-1) === '/workspace/report-B.txt');
  undo();
  expect(searched).toEqual(['A report', 'B report']);
  expect(seen.at(-1)).toBe('/workspace/report-B.txt');
});
