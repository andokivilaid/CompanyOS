/**
 * The file search query is cached under the open session, else the runtime.
 * Keyed by the runtime alone, session B reused session A's cached results
 * (two sessions can share one runtime URL) and never searched B.
 */
import { configureKortix } from '@kortix/sdk';
import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

const searched: string[] = [];
const { sessionFilesScope, setSessionDriveFilesScope } = await import('../../../internal/files/session-drive-files');
mock.module('../search/workspace-search-service', () => ({
  searchWorkspaceFilePaths: async (query: string) => {
    const session = sessionFilesScope()?.sessionId ?? '-';
    searched.push(`${session} ${query}`);
    return [`/workspace/${query}-${session}.txt`];
  },
}));
const { useFileSearch } = await import('./use-file-search');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | null = null;
/** Lets queries settle until `done` holds, at most ~1 s. */
async function settle(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
}
afterEach(() => {
  act(() => root?.unmount());
  searched.length = 0;
});

test('switching from session A to B on one runtime searches B, never shows A’s cached results', async () => {
  // Self-hosted, no runtime bound: both sessions resolve the default sandbox's URL.
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'tok', billingEnabled: false, sandboxId: 'kortix-sandbox' });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const seen: Array<string | undefined> = [];
  function Probe() {
    seen.push(useFileSearch('report').data?.[0]);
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
