/**
 * A renamed Kortix Toolbox tool runs under the name the workspace's catalog
 * holds: a box built before the rename calls `search`, and a catalog synced
 * before it still lists `scrape`. A rule on the current name decides the old
 * one. Pure unit test: every gateway dep is faked.
 */
import { expect, test } from 'bun:test';
import { type GatewayDeps, handleCall } from './gateway';

function toolbox(catalog: string[], policies: { match: string; action: 'always_run' | 'require_approval' | 'block' }[] = []) {
  const looked: string[] = [];
  let upstream = 0;
  const deps: GatewayDeps = {
    loadConnectorBySlug: async () => ({
      connectorId: 'conn-toolbox',
      slug: 'kortix_toolbox',
      provider: 'http',
      baseUrl: 'https://toolbox.example',
      auth: { type: 'bearer', in: 'header', name: null, prefix: null },
      hasAuth: true,
      credentialMode: 'shared',
      enabled: true,
    }),
    loadAction: async (_id, relPath) => {
      looked.push(relPath);
      return catalog.includes(relPath)
        ? { path: `kortix_toolbox.${relPath}`, relPath, inputSchema: null, risk: 'read', binding: { kind: 'http', method: 'POST', path: `/${relPath}` } }
        : null;
    },
    resolveCredential: async () => 'synthetic-credential',
    loadPolicies: async () => policies,
    recordExecution: async () => 'exec-1',
    fetchImpl: async () => {
      upstream++;
      return { status: 200, ok: true, text: async () => '{}' };
    },
  };
  const call = (actionPath: string) =>
    handleCall(deps, {
      projectId: 'project-fake',
      accountId: 'account-fake',
      subject: { userId: 'user-fake', groupIds: [] },
      connectorSlug: 'kortix_toolbox',
      actionPath,
      args: {},
    });
  return { call, looked, upstreamCalls: () => upstream };
}

test('an old name runs the renamed tool', async () => {
  const t = toolbox(['web_search', 'scrape_webpage']);
  expect(await t.call('search')).toMatchObject({ status: 'ok' });
  expect(await t.call('scrape')).toMatchObject({ status: 'ok' });
  expect(t.looked).toEqual(['search', 'web_search', 'scrape', 'scrape_webpage']);
  expect(t.upstreamCalls()).toBe(2);
});

test('a catalog synced before the rename runs a new name as its old one', async () => {
  const t = toolbox(['search', 'scrape']);
  expect(await t.call('scrape_webpage')).toMatchObject({ status: 'ok' });
  expect(t.looked).toEqual(['scrape_webpage', 'scrape']);
});

test('a rule on the current name decides a call by the old name', async () => {
  const t = toolbox(['web_search'], [{ match: 'web_search', action: 'block' }]);
  expect(await t.call('search')).toMatchObject({ status: 'denied' });
  expect(t.upstreamCalls()).toBe(0);
});

test('a name that is neither is not found, and nothing else is tried', async () => {
  const t = toolbox(['web_search']);
  expect(await t.call('lookup')).toMatchObject({ status: 'denied', reason: 'action_not_found' });
  expect(t.looked).toEqual(['lookup']);
});
