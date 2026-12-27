import type { AdminConnector, Connection, ProjectSecret } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import {
  createSessionScopeCatalogSources,
  loadSessionScopeCatalog,
  sessionScopeCatalogQueryKey,
  sessionScopeQueryKey,
  useSessionScope,
} from './use-session-scope';

const secret = (identifier: string): ProjectSecret => ({
  identifier,
  name: identifier,
  project_id: 'project-1',
  secret_id: `secret-${identifier}`,
  created_by: null,
  created_at: null,
  updated_at: null,
  configured: true,
  mine: null,
  effective_source: 'shared',
  can_manage_shared: false,
});

const connector = (slug: string): AdminConnector => ({
  slug,
  name: slug,
  provider: 'composio',
  status: 'active',
  credentialMode: 'shared',
  authorizationStrategy: 'project',
  sensitive: false,
  actions: [],
  authSecret: null,
  secretSet: true,
});

const connection = (connectionId: string): Connection => ({
  connection_id: connectionId,
  connector_alias: 'mail',
  owner_type: 'project',
  owner_id: null,
  label: connectionId,
  status: 'active',
  is_default: true,
  metadata: {},
});

describe('session scope query keys', () => {
  test('uses the shared scope and catalog cache keys', () => {
    expect(sessionScopeQueryKey('project-1', 'session-1')).toEqual([
      'project-session-scope',
      'project-1',
      'session-1',
    ]);
    expect(sessionScopeCatalogQueryKey('project-1')).toEqual([
      'session-scope-catalog',
      'project-1',
      true,
      true,
    ]);
  });

  test('the permits are part of the catalog key', () => {
    // Two users on the same project get different catalogs. Sharing one cache
    // slot would serve a manager's secrets list to a member, and would strand a
    // member on "unavailable" for the whole staleTime after they are granted
    // the leaf.
    expect(sessionScopeCatalogQueryKey('project-1', { secrets: false, connectors: true })).toEqual([
      'session-scope-catalog',
      'project-1',
      false,
      true,
    ]);
    expect(
      sessionScopeCatalogQueryKey('project-1', { secrets: false, connectors: true }),
    ).not.toEqual(sessionScopeCatalogQueryKey('project-1'));
  });
});

describe('createSessionScopeCatalogSources — connections', () => {
  test('offers only accounts the creator may use, never a manage-only shared one', async () => {
    const usable = connection('conn-usable');
    const manageOnly: Connection = { ...connection('conn-manage-only'), usable: false };
    const legacy = connection('conn-legacy-server');
    const sources = createSessionScopeCatalogSources(
      new QueryClient(),
      undefined,
      async () => ({ connections: [{ ...usable, usable: true }, manageOnly, legacy] }),
    );
    expect((await sources.listConnections('project-1')).map((c) => c.connection_id)).toEqual([
      'conn-usable',
      'conn-legacy-server',
    ]);
  });
});

describe('loadSessionScopeCatalog', () => {
  test('reuses the canonical project-secrets cache', async () => {
    const queryClient = new QueryClient();
    let calls = 0;
    const response = { items: [secret('MAIL_TOKEN')], required: [], optional: [] };
    const fetchSecrets = async () => {
      calls += 1;
      return response;
    };
    const sources = createSessionScopeCatalogSources(queryClient, fetchSecrets);

    const [canonical, catalogItems] = await Promise.all([
      queryClient.fetchQuery({
        queryKey: qk.project.secrets('project-1'),
        queryFn: fetchSecrets,
        staleTime: 60_000,
      }),
      sources.listSecrets('project-1'),
    ]);

    expect(calls).toBe(1);
    expect(canonical).toEqual(response);
    expect(catalogItems).toEqual(response.items);
    expect(await sources.listSecrets('project-1')).toEqual(response.items);
    expect(calls).toBe(1);
  });

  test('reuses the canonical project-connectors cache — never a second raw request for the same list', async () => {
    // The project shell's Customize prefetch (`use-customize-prefetch.ts`)
    // already warms `qk.project.connectors(projectId)` on session-view mount.
    // Before this fix, `listConnectors` bypassed the cache entirely and asked
    // the network again — two identical `GET /connectors/...` calls for one
    // paint (the turn-latency spec (PR #7840) R4, the census's `connectors x2`).
    const queryClient = new QueryClient();
    let calls = 0;
    const response = { connectors: [connector('mail')] };
    const fetchConnectors = async (_projectId?: string, _options?: { includeSchemas?: boolean }) => {
      calls += 1;
      return response;
    };
    const sources = createSessionScopeCatalogSources(queryClient, undefined, undefined, fetchConnectors);

    const [canonical, catalogItems] = await Promise.all([
      queryClient.fetchQuery({
        queryKey: qk.project.connectors('project-1'),
        queryFn: () => fetchConnectors('project-1', { includeSchemas: false }),
        staleTime: 60_000,
      }),
      sources.listConnectors('project-1'),
    ]);

    expect(calls).toBe(1);
    expect(canonical.connectors).toEqual(response.connectors);
    expect(catalogItems).toEqual(response.connectors);
    expect(await sources.listConnectors('project-1')).toEqual(response.connectors);
    expect(calls).toBe(1);
  });

  test('loads all catalog axes as ready states', async () => {
    const calls: string[] = [];
    const result = await loadSessionScopeCatalog('project-1', {
      listSecrets: async (projectId) => {
        calls.push(`secrets:${projectId}`);
        return [secret('MAIL_TOKEN')];
      },
      listConnectors: async (projectId) => {
        calls.push(`connectors:${projectId}`);
        return [connector('mail')];
      },
      listConnections: async (projectId) => {
        calls.push(`connections:${projectId}`);
        return [connection('connection-mail')];
      },
    });

    expect(calls).toEqual(['secrets:project-1', 'connectors:project-1', 'connections:project-1']);
    expect(result.raw.secrets).toEqual({
      status: 'ready',
      items: [secret('MAIL_TOKEN')],
    });
    expect(result.raw.connectors).toEqual({
      status: 'ready',
      items: [connector('mail')],
    });
    expect(result.raw.connections).toEqual({
      status: 'ready',
      items: [connection('connection-mail')],
    });
    expect(result.errors).toEqual({
      secrets: null,
      connectors: null,
      connections: null,
    });
  });

  test('keeps failed axes unavailable and preserves successful empty catalogs', async () => {
    const result = await loadSessionScopeCatalog('project-1', {
      listSecrets: async () => {
        throw new Error('secret catalog denied');
      },
      listConnectors: async () => [],
      listConnections: async () => {
        throw new Error('connection catalog denied');
      },
    });

    expect(result.raw.secrets).toEqual({ status: 'unavailable' });
    expect(result.raw.connectors).toEqual({ status: 'ready', items: [] });
    expect(result.raw.connections).toEqual({ status: 'unavailable' });
    expect(result.errors.secrets?.message).toBe('secret catalog denied');
    expect(result.errors.connectors).toBeNull();
    expect(result.errors.connections?.message).toBe('connection catalog denied');
  });

  test('an unpermitted axis is NOT requested', async () => {
    // The point of the permits. A project `member` holds neither
    // project.secret.read nor project.connector.read, so both of these used to
    // be sent and refused — two 403s on every project-home load.
    const calls: string[] = [];
    const result = await loadSessionScopeCatalog(
      'project-1',
      {
        listSecrets: async () => {
          calls.push('secrets');
          return [secret('MAIL_TOKEN')];
        },
        listConnectors: async () => {
          calls.push('connectors');
          return [connector('mail')];
        },
        listConnections: async () => {
          calls.push('connections');
          return [connection('conn-1')];
        },
      },
      { secrets: false, connectors: false },
    );

    expect(calls).toEqual(['connections']);
    expect(result.raw.secrets).toEqual({ status: 'unavailable' });
    expect(result.raw.connectors).toEqual({ status: 'unavailable' });
    // Connections stays in: project.connector.connections IS in the member
    // baseline, and that endpoint answers 200 for a member.
    expect(result.raw.connections).toEqual({ status: 'ready', items: [connection('conn-1')] });
  });

  test('a skipped axis reports no error — it did not fail, it was never asked', async () => {
    // `firstCatalogError` drives a visible failure state. A permission the user
    // simply does not hold is not a failure, so nothing must surface.
    const result = await loadSessionScopeCatalog(
      'project-1',
      {
        listSecrets: async () => [secret('MAIL_TOKEN')],
        listConnectors: async () => [connector('mail')],
        listConnections: async () => [connection('conn-1')],
      },
      { secrets: false, connectors: true },
    );

    expect(result.raw.secrets).toEqual({ status: 'unavailable' });
    expect(result.errors.secrets).toBeNull();
    expect(result.raw.connectors).toEqual({ status: 'ready', items: [connector('mail')] });
  });
});

// Source pin. The scope catalog gates its query on manager-tier leaves; that
// behaviour is not observable from the pure loader above, and it is one
// careless edit away from silently sending the request again. (The model
// connection gate sends no /secrets request since #10320.)
const scopeSrc = await Bun.file(new URL('./use-session-scope.ts', import.meta.url).pathname).text();

describe('project-home makes no request it knows will 403', () => {
  test('the scope catalog probes both leaves and holds the query until they answer', () => {
    expect(scopeSrc).toContain('useProjectCans');
    expect(scopeSrc).toContain('PROJECT_ACTIONS.PROJECT_SECRET_READ');
    expect(scopeSrc).toContain('PROJECT_ACTIONS.PROJECT_CONNECTOR_READ');
    // Without the resolved-gate the query fires once with the loading default
    // (both false) and again with the real answer.
    expect(scopeSrc).toContain('catalogPermitsResolved');
    expect(scopeSrc).toContain('enabled: Boolean(projectId) && catalogPermitsResolved');
  });
});

describe('useSessionScope and the query cache (KRTX-5779)', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  /** Mounts the hook in `client`; `seen` gets each render's `isCatalogLoading`. */
  async function mountScope(client: QueryClient, input: Parameters<typeof useSessionScope>[0], seen: boolean[] = []) {
    function Probe() {
      seen.push(useSessionScope(input).isCatalogLoading);
      return null;
    }
    let tree: ReactTestRenderer | null = null;
    await act(async () => {
      tree = create(createElement(QueryClientProvider, { client }, createElement(Probe)));
    });
    return async () => act(async () => tree?.unmount());
  }

  test('a cache event reads one entry: it never scans every cached query', async () => {
    const client = new QueryClient();
    const cache = client.getQueryCache();
    let scans = 0;
    const findAll = cache.findAll.bind(cache);
    cache.findAll = (filters) => {
      scans += 1;
      return findAll(filters);
    };
    const unmount = await mountScope(client, { projectId: undefined, sessionId: undefined, agentName: undefined });
    scans = 0;
    // A session switch adds and removes hundreds of observers and queries: each is a cache event.
    await act(async () => {
      for (let i = 0; i < 100; i += 1) client.setQueryData(['synthetic', i], i);
    });
    expect(scans).toBe(0);
    await unmount();
    client.clear();
  });

  test('the project config read settling still ends the catalog wait', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The project read starts while the chat mounts, then fails: the wait must end with it.
    let fail: (error: Error) => void = () => {};
    void client.prefetchQuery({
      queryKey: qk.project.detail('project-1'),
      queryFn: () => new Promise<never>((_, reject) => (fail = reject)),
    });
    const loading: boolean[] = [];
    const unmount = await mountScope(client, { projectId: 'project-1', sessionId: undefined, agentName: 'agent-1' }, loading);
    expect(loading.at(-1)).toBe(true);
    await act(async () => fail(new Error('synthetic project read failure')));
    expect(loading.at(-1)).toBe(false);
    await unmount();
    client.clear();
  });
});
