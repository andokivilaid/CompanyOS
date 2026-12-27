// Run from apps/api: bun --env-file=scripts/test.env scripts/connector-call-bench.ts
import { Composio } from '@composio/core';
import { Hono } from 'hono';
import { strict as assert } from 'node:assert';
import { createConnectorRouter } from '../src/connectors/router';
import { connectorWorkspacesApp } from '../src/workspaces';
import { executeComposio, type ComposioRuntime } from '../src/connectors/composio';

// Fixed, synthetic provider. Every tenth metadata read takes 120ms in the tail profile; all other hops cost 25ms.
for (const slowReads of [true, false]) {
  const counts = { resume: 0, state: 0, execute: 0, direct: 0, audit: 0 };
  const executed = new Set<number>();
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/contacts') {
      counts.direct++;
      await Bun.sleep(25);
      return Response.json({ items: [] });
    }
    const [, id, op] = path.match(/\/session\/(trs_[ab])(?:\/(toolkits|execute))?$/) ?? [];
    assert(id);
    if (!op) {
      counts.resume++;
      await Bun.sleep(slowReads && counts.resume % 10 === 0 ? 120 : 25);
      return Response.json({ session_id: id, config: { preload: { tools: 'all' } }, config_version: 1,
        mcp: { url: 'https://example.test/mcp', type: 'http' } });
    }
    await Bun.sleep(25);
    if (op === 'toolkits') {
      counts.state++;
      return Response.json({ items: [{ slug: 'gmail', name: 'Gmail', is_no_auth: false,
        connected_account: { status: 'ACTIVE', id: 'ca_' + id.at(-1), auth_config: {
          id: 'auth', auth_scheme: 'OAUTH2', is_composio_managed: true } } }], total_pages: 1 });
    }
    const { arguments: { index } } = await req.json();
    assert(!executed.has(index));
    executed.add(index);
    counts.execute++;
    return Response.json({ data: { index, id }, error: null, log_id: 'log_' + index });
  } });
  const sdk = new Composio({ apiKey: 'synthetic-key', baseURL: upstream.url.href, allowTracking: false, disableVersionCheck: true });
  const runtime: ComposioRuntime = { sessions: {
    async create() { throw new Error('expected a persisted session'); },
    async use(id) {
      const handle = await sdk.sessions.use(id);
      return {
        sessionId: handle.sessionId,
        tools: async () => { throw new Error('unexpected schema lookup'); },
        authorize: async () => { throw new Error('unexpected authorization'); },
        toolkits: options => handle.toolkits(options),
        execute: (slug, args) => handle.execute(slug, args),
      };
    },
  } };
  const router = createConnectorRouter({
    resolvePrincipal: async () => null,
    resolveProjectPrincipal: async (_, projectId) => projectId === 'denied' ? null : {
      projectId, userId: 'member', accountId: 'org', sessionId: 'agent-session',
      subject: { userId: 'member', groupIds: [] },
    },
    resolveAdmin: async () => null, listCatalog: async () => [], featureFlagEnabled: async () => false,
    listConnectors: async () => [], syncConnectors: async () => ({ synced: 0, errors: [] }),
    makeGatewayDeps({ requestedConnectorAccount: label }) {
      const direct = label === 'direct';
      return {
        loadConnectorBySlug: async (_, slug) => ({ slug, connectorId: slug, connectionId: 'row_' + label,
          connectionMetadata: { session_id: 'trs_' + label, connected_account_id: 'ca_' + label },
          provider: direct ? 'openapi' : 'composio', baseUrl: direct ? 'https://crm.example.test' : null,
          auth: { type: 'none', in: 'header', name: null, prefix: null }, hasAuth: !direct,
          credentialMode: 'shared', enabled: true }),
        loadAction: async () => ({ path: direct ? 'crm.list' : 'gmail.read', relPath: direct ? 'list' : 'read',
          inputSchema: null, risk: 'read', binding: direct
            ? { kind: 'openapi', method: 'GET', path: '/contacts', server: null }
            : { kind: 'composio', toolkit: 'gmail', toolSlug: 'GMAIL_READ' } }),
        resolveCredential: async () => null, loadPolicies: async () => [], loadDefaultMode: async () => 'allow_all',
        recordExecution: async () => String(++counts.audit),
        fetchImpl: async () => fetch(new URL('/contacts', upstream.url)),
        executeComposio: input => executeComposio({ ...input, runtime }),
      };
    },
  });
  const app = new Hono().route('/v1/connectors', connectorWorkspacesApp(router));
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  const times: number[] = [];
  const status: Record<number, number> = {};
  async function call(index: number) {
    const denied = index % 50 === 49;
    const direct = index % 10 === 0;
    const account = direct ? 'direct' : index % 2 ? 'a' : 'b';
    const url = new URL('/v1/connectors/workspaces/' + (denied ? 'denied' : 'workspace') + '/call', api.url);
    const start = performance.now();
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connector: direct ? 'crm' : 'gmail', action: direct ? 'list' : 'read',
        account, args: direct ? {} : { index } }) });
    const body = await response.json();
    times.push(performance.now() - start);
    status[response.status] = (status[response.status] ?? 0) + 1;
    assert.equal(response.status, denied ? 403 : 200, JSON.stringify(body));
    if (!denied) assert.deepEqual(direct ? body.data : body.data.result, direct ? { items: [] } : { index, id: 'trs_' + account });
  }
  try {
    for (let i = 0; i < 200; i += 4) await Promise.all([0, 1, 2, 3].map(j => call(i + j)));
    times.sort((a, b) => a - b);
    assert.equal(counts.audit, 196);
    assert.equal(counts.state, 176);
    assert.equal(executed.size, 176);
    assert.equal(counts.execute, 176);
    assert.equal(counts.direct, 20);
    console.log(JSON.stringify({ slowReads, n: times.length, p50: times[100], p95: times[190], status, counts }));
  } finally {
    api.stop(true);
    upstream.stop(true);
  }
}
