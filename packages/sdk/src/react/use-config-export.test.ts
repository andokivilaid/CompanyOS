import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-config-versions.test.ts`: the React Query hooks
// return their config, so the wiring is asserted without a render tree.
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

const { useConfigExport } = await import('./use-config-export');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
beforeEach(() => {
  invalidated = [];
  calls = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify({ status: 'due' }), { status: 202, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

describe('useConfigExport', () => {
  test('reads the export under the workspace scope, and is disabled without a workspace', () => {
    const query = useConfigExport('W1') as any;
    expect(query.queryKey).toEqual(qk.project.configExport('W1'));
    expect(query.queryKey.slice(0, qk.project.scope('W1').length)).toEqual([...qk.project.scope('W1')]);
    expect(query.enabled).toBe(true);
    expect((useConfigExport(null) as any).enabled).toBe(false);
  });

  test('run and setPaused call their routes, never retry, and refresh the export', async () => {
    const { run, setPaused } = useConfigExport('W1') as any;
    await run.mutationFn();
    await setPaused.mutationFn(true);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', 'http://test.local/workspaces/W1/config/export/run', undefined],
      ['PUT', 'http://test.local/workspaces/W1/config/export', { paused: true }],
    ]);
    for (const mutation of [run, setPaused]) {
      expect(mutation.retry).toBe(false);
      invalidated = [];
      await mutation.onSettled();
      expect(invalidated).toEqual([[...qk.project.configExport('W1')]]);
    }
  });

  test('a write without a workspace rejects and sends nothing', async () => {
    const { run, setPaused } = useConfigExport(undefined) as any;
    await expect(run.mutationFn()).rejects.toThrow('no workspace');
    await expect(setPaused.mutationFn(false)).rejects.toThrow('no workspace');
    expect(calls).toEqual([]);
  });
});
