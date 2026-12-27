/**
 * Drive-style Access Plan A7.7: removing a connector from an agent with
 * `path_access` on is one save (one version): the access write carries
 * `revoke`, and the agent's grant is not written a second time. With the flag
 * off the remove is the two writes it was: the access rows, then the grant.
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';

import { useSaveConnectorAccess } from './use-connector-access';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PROJECT = 'proj-synthetic';
let experimental: Record<string, unknown> = {};
const calls: Array<{ method: string; path: string; body?: string }> = [];
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ method, path: url.pathname, body });
    if (url.pathname === `/v1/workspaces/${PROJECT}`) return Response.json({ project_id: PROJECT, name: 'Synthetic', experimental });
    if (url.pathname.includes('/access/')) {
      const revoke = body ? (JSON.parse(body) as { revoke?: unknown }).revoke : undefined;
      return Response.json({ ok: true, agent: 'scout', slug: 'mail', ...(revoke ? { revoked: true } : {}) });
    }
    if (method === 'GET' && url.pathname.endsWith('/agents/scout/config')) {
      return Response.json({ ok: true, agent: 'scout', schema_version: 3, block: { connectors: ['mail', 'crm'] } });
    }
    return Response.json({ ok: true, agent: 'scout', schema_version: 3, block: {} });
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));
beforeEach(() => {
  calls.length = 0;
});

async function removeMail() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  let save: ReturnType<typeof useSaveConnectorAccess> | undefined;
  function Probe() {
    save = useSaveConnectorAccess(PROJECT);
    return null;
  }
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  calls.length = 0;
  await act(async () => {
    await save!.mutateAsync({ agent: 'scout', slug: 'mail', accounts: [], remove: { allSlugs: ['mail', 'crm'] } });
  });
  await act(async () => renderer?.unmount());
  client.clear();
  return calls.filter((c) => c.method !== 'GET' || !c.path.endsWith(`/workspaces/${PROJECT}`));
}

test('path_access on: one write, with revoke; the grant is not written again', async () => {
  experimental = { path_access: true, config_volume: true };
  const writes = await removeMail();
  expect(writes).toEqual([
    {
      method: 'PUT',
      path: `/v1/connectors/workspaces/${PROJECT}/agents/scout/access/mail`,
      body: JSON.stringify({ accounts: [], revoke: { all_slugs: ['mail', 'crm'] } }),
    },
  ]);
});

test('flag off: the access rows, then the grant, as before', async () => {
  experimental = {};
  const writes = await removeMail();
  expect(writes[0]).toEqual({ method: 'PUT', path: `/v1/connectors/workspaces/${PROJECT}/agents/scout/access/mail`, body: JSON.stringify({ accounts: [] }) });
  expect(writes.map((c) => c.method)).toEqual(['PUT', 'GET', expect.any(String)]);
  expect(writes[2].body).toContain('"connectors":["crm"]');
});
