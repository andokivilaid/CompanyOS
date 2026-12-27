import { beforeEach, describe, expect, mock, test } from 'bun:test';

// The `use-admin-projects.test.ts` harness: `useQuery` and `useMutation` return
// their config, so each hook runs as a plain function and the test calls the
// `queryFn` / `mutationFn` it built. `backendApi` records the request; the
// `path_access` flag is the one input the read gates on.

type Call = { method: string; path: string; body?: unknown };
let calls: Call[] = [];
let flagOn = true;
let cached: Array<{ key: unknown; value: unknown }> = [];

mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    setQueryData: (key: unknown, value: unknown) => cached.push({ key, value }),
    invalidateQueries: () => {},
  }),
}));
mock.module('./use-feature-flag', () => ({
  useFeatureFlag: (_projectId: string, key: string) => ({ enabled: key === 'path_access' && flagOn, isLoading: false }),
}));
mock.module('../core/http/api-client', () => ({
  backendApi: {
    get: async (path: string) => {
      calls.push({ method: 'GET', path });
      return { data: { agent_name: 'writer', file_scope: ['notes', 'plan.md'], updated_at: '2026-12-13T10:00:00.000Z' }, error: null, success: true };
    },
    put: async (path: string, body: unknown) => {
      calls.push({ method: 'PUT', path, body });
      const scope = (body as { file_scope: string[] | null }).file_scope;
      return { data: { agent_name: 'writer', file_scope: scope, updated_at: scope ? '2026-12-13T11:00:00.000Z' : null }, error: null, success: true };
    },
  },
}));

const { useAgentFileScope, useSetAgentFileScope } = await import('./use-agent-file-scope');
const { qk } = await import('./query-keys');

beforeEach(() => {
  calls = [];
  flagOn = true;
  cached = [];
});

describe('useAgentFileScope: your saved file scope for one agent', () => {
  test('reads GET /workspaces/:id/agents/:agent/file-scope under the per-agent key', async () => {
    const hook = useAgentFileScope('p1', 'writer') as any;
    expect(hook.queryKey).toEqual(qk.project.agentFileScope('p1', 'writer'));
    expect(hook.enabled).toBe(true);
    expect(await hook.queryFn()).toEqual({ agent_name: 'writer', file_scope: ['notes', 'plan.md'], updated_at: '2026-12-13T10:00:00.000Z' });
    expect(calls).toEqual([{ method: 'GET', path: '/workspaces/p1/agents/writer/file-scope' }]);
  });

  test('sends no request while path_access is off: the route answers 404 then', () => {
    flagOn = false;
    expect((useAgentFileScope('p1', 'writer') as any).enabled).toBe(false);
  });

  test('sends no request without a workspace, without an agent, or when the caller disables it', () => {
    expect((useAgentFileScope(undefined, 'writer') as any).enabled).toBe(false);
    expect((useAgentFileScope('p1', null) as any).enabled).toBe(false);
    expect((useAgentFileScope('p1', 'writer', { enabled: false }) as any).enabled).toBe(false);
  });

  test('the key is per agent: two agents never share one cached default', () => {
    expect(qk.project.agentFileScope('p1', 'writer')).not.toEqual(qk.project.agentFileScope('p1', 'reviewer'));
    expect(qk.project.agentFileScope('p1', 'writer').slice(0, qk.project.scope('p1').length)).toEqual([...qk.project.scope('p1')]);
  });
});

describe('useSetAgentFileScope: save or remove your default', () => {
  test('a list saves it with PUT and the read answers the saved value at once', async () => {
    const hook = useSetAgentFileScope('p1', 'writer') as any;
    const saved = await hook.mutationFn(['notes', 'plan.md']);
    expect(calls).toEqual([{ method: 'PUT', path: '/workspaces/p1/agents/writer/file-scope', body: { file_scope: ['notes', 'plan.md'] } }]);
    hook.onSuccess(saved);
    expect(cached).toEqual([{ key: qk.project.agentFileScope('p1', 'writer'), value: saved }]);
  });

  test('[] saves "none of your files"; null removes the default (your whole folder again)', async () => {
    const hook = useSetAgentFileScope('p1', 'writer') as any;
    await hook.mutationFn([]);
    await hook.mutationFn(null);
    expect(calls.map((c) => c.body)).toEqual([{ file_scope: [] }, { file_scope: null }]);
  });

  test('an agent name is sent URL-encoded', async () => {
    const hook = useSetAgentFileScope('p1', 'my agent') as any;
    await hook.mutationFn(null);
    expect(calls[0]!.path).toBe('/workspaces/p1/agents/my%20agent/file-scope');
  });
});
