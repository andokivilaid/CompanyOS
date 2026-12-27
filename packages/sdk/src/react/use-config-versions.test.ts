import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-project-memory.test.ts`: the React Query hooks return
// their config, so the wiring is asserted without a render tree.
let invalidated: unknown[][] = [];
mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useInfiniteQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    invalidateQueries: (opts: { queryKey: unknown[] }) => {
      invalidated.push(opts.queryKey);
    },
  }),
}));

const { useConfigVersion, useConfigVersions } = await import('./use-config-versions');
const { changeRequestsKey } = await import('./use-change-requests');
const { qk } = await import('./query-keys');
const { contract } = await import('./query-contracts');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
let response: unknown = {};
beforeEach(() => {
  invalidated = [];
  calls = [];
  response = {};
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

const base = 'http://test.local/workspaces/W1/config';
const applied = { status: 'applied', version: { id: 'vc_2' }, noop: false };

describe('config version query keys', () => {
  test('every config version key sits under the workspace scope and one config-versions prefix', () => {
    const scope = qk.project.scope('W1');
    const prefix = qk.project.configVersions('W1');
    expect(prefix.slice(0, scope.length)).toEqual([...scope]);
    for (const key of [qk.project.configVersionPages('W1', 20), qk.project.configVersion('W1', 'vc_1')]) {
      expect(key.slice(0, prefix.length)).toEqual([...prefix]);
    }
  });

  test('two page sizes, two versions and two workspaces get their own cache slots', () => {
    expect(qk.project.configVersionPages('W1', 20)).not.toEqual(qk.project.configVersionPages('W1', 50) as never);
    expect(qk.project.configVersion('W1', 'vc_1')).not.toEqual(qk.project.configVersion('W1', 'vc_2') as never);
    expect(qk.project.configVersions('W1')).not.toEqual(qk.project.configVersions('W2') as never);
  });
});

describe('useConfigVersions', () => {
  test('pages the list with the cursor the last page returned', async () => {
    response = { versions: [], next_cursor: 'c2', head: 'vc_2' };
    const list = useConfigVersions('W1', { limit: 50 }) as any;
    expect(list.queryKey).toEqual(qk.project.configVersionPages('W1', 50));
    expect(list.enabled).toBe(true);
    expect(list.initialPageParam).toBeUndefined();
    await list.queryFn({ pageParam: undefined });
    await list.queryFn({ pageParam: 'c2' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${base}/versions?limit=50`,
      `GET ${base}/versions?limit=50&cursor=c2`,
    ]);
    expect(list.getNextPageParam({ versions: [], next_cursor: 'c3', head: 'vc_2' })).toBe('c3');
    expect(list.getNextPageParam({ versions: [], next_cursor: null, head: 'vc_2' })).toBeUndefined();
  });

  test('carries the inventory freshness contract: agents save versions too', () => {
    const list = useConfigVersions('W1') as any;
    expect(list.queryKey).toEqual(qk.project.configVersionPages('W1', undefined));
    expect(list.staleTime).toBe(contract('inventory').staleTime);
  });

  test('is disabled without a workspace or when the caller disables it', () => {
    expect((useConfigVersions(null) as any).enabled).toBe(false);
    expect((useConfigVersions('W1', { enabled: false }) as any).enabled).toBe(false);
  });

  test('save, restore and revert call their routes; an applied change refreshes every read of the workspace', async () => {
    response = applied;
    const { save, restore, revert } = useConfigVersions('W1') as any;
    await save.mutationFn({ files: [], removes: ['a.md'], base: 'vc_1', message: 'm' });
    await restore.mutationFn({ version: 'vc_1' });
    await revert.mutationFn({ versionId: 'vc_2', input: { message: 'undo' } });
    expect(calls).toEqual([
      { method: 'POST', url: `${base}/changes`, body: { files: [], removes: ['a.md'], base: 'vc_1', message: 'm' } },
      { method: 'POST', url: `${base}/restore`, body: { version: 'vc_1' } },
      { method: 'POST', url: `${base}/versions/vc_2/revert`, body: { message: 'undo' } },
    ]);
    for (const mutation of [save, restore, revert]) {
      invalidated = [];
      await mutation.onSuccess(applied);
      // A config change can touch agents, skills, triggers and connectors: every read of the workspace.
      expect(invalidated).toEqual([[...qk.project.scope('W1')]]);
    }
  });

  test('a change equal to the head (noop) refreshes nothing; a held change refreshes only the change requests, where it waits', async () => {
    const { save, restore, revert } = useConfigVersions('W1') as any;
    for (const mutation of [save, restore, revert]) {
      invalidated = [];
      await mutation.onSuccess({ ...applied, noop: true });
      expect(invalidated).toEqual([]);
      await mutation.onSuccess({ status: 'held', held: true, change_request: { cr_id: 'cr-1', number: 1, url: 'u' }, message: 'held' });
      expect(invalidated).toEqual([[...changeRequestsKey('W1')]]);
    }
  });

  test('a failed write refreshes every read of the workspace and shows no generic toast: a 503 may have landed', async () => {
    const { save, restore, revert } = useConfigVersions('W1') as any;
    for (const mutation of [save, restore, revert]) {
      invalidated = [];
      await mutation.onError(new Error('synthetic'));
      expect(invalidated).toEqual([[...qk.project.scope('W1')]]);
    }
  });

  test('a write never retries: a write that answered 503 may have landed', () => {
    const { save, restore, revert } = useConfigVersions('W1') as any;
    expect([save.retry, restore.retry, revert.retry]).toEqual([false, false, false]);
  });

  test('a write without a workspace rejects and sends nothing', async () => {
    const { save, restore, revert } = useConfigVersions(null) as any;
    for (const run of [
      () => save.mutationFn({ files: [], removes: [], base: 'vc_1', message: 'm' }),
      () => restore.mutationFn({ version: 'vc_1' }),
      () => revert.mutationFn({ versionId: 'vc_2' }),
    ]) {
      await expect(run()).rejects.toThrow('no workspace');
    }
    expect(calls).toEqual([]);
  });
});

describe('useConfigVersion', () => {
  test('reads one version with its files and diff', async () => {
    response = { version: { id: 'vc_2' }, files: [], files_truncated: false, diff: [] };
    const one = useConfigVersion('W1', 'vc_2') as any;
    expect(one.queryKey).toEqual(qk.project.configVersion('W1', 'vc_2'));
    expect(one.enabled).toBe(true);
    expect(one.staleTime).toBe(contract('config').staleTime);
    await one.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${base}/versions/vc_2`]);
  });

  test('is disabled without both ids or when the caller disables it', () => {
    expect((useConfigVersion(null, 'vc_2') as any).enabled).toBe(false);
    expect((useConfigVersion('W1', undefined) as any).enabled).toBe(false);
    expect((useConfigVersion('W1', 'vc_2', { enabled: false }) as any).enabled).toBe(false);
  });
});
