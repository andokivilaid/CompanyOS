/**
 * Drive-style Access Plan A7.7 with AD53: a connector whose default account is
 * one the caller is not shown (another member's private account,
 * `has_hidden_default`) is listed so the agent page can say it runs as another
 * member's account. Flag on or off, as the API answers it; an older API that
 * sends no field lists nothing.
 */
import { afterAll, expect, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create } from 'react-test-renderer';

import { useHiddenDefaultConnectors } from './use-connector-access';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PROJECT = 'proj-synthetic';
let experimental: Record<string, unknown> = {};
const cell = (slug: string, extra: Record<string, unknown>) => ({
  slug,
  name: slug,
  granted: true,
  source: 'access',
  policy_set: null,
  accounts: [],
  runs_as: null,
  problem: 'no_account',
  ...extra,
});
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic-token',
  fetch: async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === `/v1/workspaces/${PROJECT}`) return Response.json({ project_id: PROJECT, name: 'Synthetic', experimental });
    if (url.pathname === `/v1/connectors/workspaces/${PROJECT}/agents/scout/access`) {
      return Response.json({
        agent: 'scout',
        connectors: [cell('mail', { has_hidden_default: true }), cell('crm', { has_hidden_default: false }), cell('older-api', {})],
      });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));

async function hiddenDefaults(): Promise<string[]> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let slugs: string[] = [];
  function Probe() {
    slugs = useHiddenDefaultConnectors(PROJECT, 'scout').map((c) => c.slug);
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
  await act(async () => renderer?.unmount());
  client.clear();
  return slugs;
}

test('path_access on: the connector whose default the caller is not shown', async () => {
  experimental = { path_access: true, config_volume: true };
  expect(await hiddenDefaults()).toEqual(['mail']);
});

test('flag off: the same, as the API answers it', async () => {
  experimental = {};
  expect(await hiddenDefaults()).toEqual(['mail']);
});
