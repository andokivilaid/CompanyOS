import { beforeEach, describe, expect, mock, test } from 'bun:test';

// `useRuntimeProviders` owns the runtime query's retry policy (`retry: 10`,
// backoff capped at 8 s). A 401 from a dead token is permanent: retrying it
// cannot succeed. The gateway query leaves retries to the REST client;
// `providers-recovery.test.ts` runs it through a real QueryClient. Same harness
// as `../use-tunnel.test.ts`: react-query is reduced to identity functions so a
// hook returns its config.

let rowData: unknown = null;
let routeProjectId: string | null = 'P1';

mock.module('react', () => ({
  useMemo: (fn: () => unknown) => fn(),
  useContext: () => null,
}));

mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => ({
    ...config,
    data: rowData,
    isSuccess: true,
    isLoading: false,
  }),
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({
    fetchQuery: async (opts: { queryFn: () => Promise<unknown> }) => opts.queryFn(),
    invalidateQueries: () => {},
    getQueryData: () => undefined,
  }),
}));

mock.module('../route-project', () => ({
  useKortixRouteWorkspaceId: () => routeProjectId,
}));

mock.module('./keys', () => ({
  useRuntimeReady: () => true,
  runtimeKeys: { providers: () => ['runtime', 'providers'] },
}));

mock.module('../../core/rest/projects-client', () => ({
  getProject: async () => rowData,
  getWorkspaceModelPicker: async () => ({ models: [] }),
  getWorkspaceLlmCatalogProviders: async () => ({ providers: [] }),
  listWorkspaceSecrets: async () => ({ items: [] }),
}));

const providers = await import('./providers');

beforeEach(() => {
  rowData = { experimental: {} };
  routeProjectId = 'P1';
});

type Config = {
  retry?: (failureCount: number, error: unknown) => boolean;
  queryKey?: unknown[];
  enabled?: boolean;
};

describe('useRuntimeProviders on a project route', () => {
  test('always reads the gateway picker, whatever a stored llm_gateway says', () => {
    for (const experimental of [{}, { llm_gateway: false }, { llm_gateway: true }]) {
      rowData = { experimental };
      const config = providers.useRuntimeProviders() as Config;
      expect(config.queryKey).toEqual(['project-providers', 'P1', 'gateway']);
      expect(config.enabled).toBe(true);
    }
  });
});

describe('useRuntimeProviders runtime query retry policy (no project route)', () => {
  test('does not retry a 401 from a dead token', () => {
    routeProjectId = null;
    const config = providers.useRuntimeProviders() as Config;
    // The shape the runtime queryFn actually throws: the runtime client resolves
    // `{ error, response }` and the react-layer unwrap throws an Error carrying
    // the status (see shared.ts unwrap + the engine test in use-tunnel-retry).
    const dead401 = Object.assign(new Error('{"detail":"Invalid or expired token"}'), {
      status: 401,
    });
    expect(config.retry!(0, dead401)).toBe(false);
  });

  test('still retries the status-less boot race (no connected models yet) up to the cap', () => {
    routeProjectId = null;
    const config = providers.useRuntimeProviders() as Config;
    const bootRace = new Error(
      'runtime provider list has no connected models yet — sandbox still warming up',
    );
    expect(config.retry!(0, bootRace)).toBe(true);
    expect(config.retry!(10, bootRace)).toBe(false);
  });
});
