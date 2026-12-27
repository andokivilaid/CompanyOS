import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-config-export.test.ts`: the React Query hooks return
// their config, so the wiring is asserted without a render tree.
let invalidated: unknown[][] = [];
mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
  }),
}));

const { useGitSync } = await import('./use-git-sync');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
beforeEach(() => {
  invalidated = [];
  calls = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

describe('useGitSync', () => {
  test('reads the sync under the workspace scope, and is disabled without a workspace', () => {
    const query = useGitSync('W1') as any;
    expect(query.queryKey).toEqual(qk.project.gitSync('W1'));
    expect(query.queryKey.slice(0, qk.project.scope('W1').length)).toEqual([...qk.project.scope('W1')]);
    expect(query.enabled).toBe(true);
    expect((useGitSync(null) as any).enabled).toBe(false);
    expect((useGitSync('W1', { enabled: false }) as any).enabled).toBe(false);
  });

  test('setEnabled, run and confirmDeletes call their routes, never retry, and refresh the sync and the export', async () => {
    const { setEnabled, run, confirmDeletes } = useGitSync('W1') as any;
    await setEnabled.mutationFn(true);
    await run.mutationFn();
    await confirmDeletes.mutationFn('d1');
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['PUT', 'http://test.local/workspaces/W1/git/sync', { enabled: true }],
      ['POST', 'http://test.local/workspaces/W1/git/sync/run', undefined],
      ['POST', 'http://test.local/workspaces/W1/git/sync/deletes/confirm', { digest: 'd1' }],
    ]);
    for (const mutation of [setEnabled, run, confirmDeletes]) {
      expect(mutation.retry).toBe(false);
      invalidated = [];
      await mutation.onSettled();
      // The export names the branch the sync writes.
      expect(invalidated).toEqual([[...qk.project.gitSync('W1')], [...qk.project.configExport('W1')]]);
    }
  });

  test('a write without a workspace rejects and sends nothing', async () => {
    const { setEnabled, run, confirmDeletes } = useGitSync(undefined) as any;
    await expect(setEnabled.mutationFn(true)).rejects.toThrow('no workspace');
    await expect(run.mutationFn()).rejects.toThrow('no workspace');
    await expect(confirmDeletes.mutationFn('d1')).rejects.toThrow('no workspace');
    expect(calls).toEqual([]);
  });
});
