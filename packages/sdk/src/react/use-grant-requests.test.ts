import { beforeEach, describe, expect, mock, test } from 'bun:test';

// Same harness as `./use-reminders.test.ts`: `useQuery`/`useMutation` return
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

const { useGrantRequests, useRequestAccess } = await import('./use-grant-requests');
const { qk } = await import('./query-keys');
const { contract } = await import('./query-contracts');

type Call = { method: string; url: string; body: unknown };
let calls: Call[] = [];

async function stubFetch(response: unknown, status = 200) {
  const { configureKortix } = await import('../core/http/config');
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ method: opts.method ?? 'GET', url: String(url), body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  invalidated = [];
});

describe('useGrantRequests', () => {
  test('reads the workspace grant-requests key, disabled until the id is known', () => {
    const hook = useGrantRequests('w1') as any;
    expect(hook.queryKey).toEqual(qk.project.grantRequests('w1'));
    expect(hook.enabled).toBe(true);
    expect((useGrantRequests(null) as any).enabled).toBe(false);
    expect((useGrantRequests('w1', { enabled: false }) as any).enabled).toBe(false);
  });

  test('refetchInterval polls the list while the caller waits for a decision; without it the shared contract decides', () => {
    expect(useGrantRequests('w1', { refetchInterval: 15_000 })).toMatchObject({ refetchInterval: 15_000 });
    expect(useGrantRequests('w1')).toMatchObject({ refetchInterval: contract('inventory').refetchInterval });
  });

  test('the list is GET /workspaces/:id/grant-requests', async () => {
    await stubFetch({ requests: [{ request_id: 'r1' }] });
    const result = await (useGrantRequests('w1') as any).queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET http://test.local/workspaces/w1/grant-requests']);
    expect(result.requests).toEqual([{ request_id: 'r1' }]);
  });

  test('decide posts the decision, then refreshes the requests, the asks and Needs you', async () => {
    await stubFetch({ ok: true, request_id: 'r 1', decision: 'allow', outcome: 'granted', delivery: 'none' });
    const hook = useGrantRequests('w1') as any;
    const answer = await hook.decide.mutationFn({ requestId: 'r 1', decision: 'allow' });
    expect(calls).toEqual([
      { method: 'POST', url: 'http://test.local/workspaces/w1/grant-requests/r%201/decide', body: { decision: 'allow' } },
    ]);
    expect(answer.outcome).toBe('granted');
    await hook.decide.onSettled();
    expect(invalidated).toEqual([
      [...qk.project.grantRequests('w1')],
      [...qk.project.asks('w1')],
      [...qk.project.needsYou('w1')],
    ]);
  });

  test('a refused decide rejects with the API message, so the row can show it', async () => {
    await stubFetch({ error: 'You may not grant the App crm.', code: 'grant_decider_not_allowed' }, 403);
    const hook = useGrantRequests('w1') as any;
    await expect(hook.decide.mutationFn({ requestId: 'r1', decision: 'allow' })).rejects.toThrow('You may not grant the App crm.');
  });
});

describe('useRequestAccess', () => {
  test('posts the refusal ask with the reason, then refreshes the requests', async () => {
    await stubFetch({ request_id: 'r9', status: 'open' });
    const hook = useRequestAccess('w1') as any;
    const request = await hook.mutationFn({ resourceType: 'app', resourceId: 'crm', level: 'use', reason: 'Monthly report' });
    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://test.local/workspaces/w1/grant-requests',
        body: { resource_type: 'app', resource_id: 'crm', level: 'use', reason: 'Monthly report' },
      },
    ]);
    expect(request.request_id).toBe('r9');
    await hook.onSuccess();
    expect(invalidated).toEqual([[...qk.project.grantRequests('w1')]]);
  });
});
