import { beforeEach, expect, mock, test } from 'bun:test';

import { configureKortix } from '../../http/config';
import { setAgentConnectorAccess } from './connectors';

let calls: Array<{ url: string; body: unknown }> = [];
let nextBody: unknown = {};

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, options: RequestInit = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(String(options.body)) : null });
    return new Response(JSON.stringify(nextBody), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });

test('`revoke` asks the API to drop the connector from the agent\'s grant in the same save, and reads `revoked`', async () => {
  nextBody = { ok: true, agent: 'support', slug: 'gmail', accounts: [], revoked: true };
  const saved = await setAgentConnectorAccess('P1', 'support', 'gmail', [], { revoke: { allSlugs: ['gmail', 'slack'] } });
  expect(calls).toEqual([
    { url: 'http://test.local/connectors/workspaces/P1/agents/support/access/gmail', body: { accounts: [], revoke: { all_slugs: ['gmail', 'slack'] } } },
  ]);
  expect(saved.revoked).toBe(true);
});

test('without `revoke` the body is as before', async () => {
  nextBody = { ok: true, agent: 'support', slug: 'gmail', accounts: [] };
  const saved = await setAgentConnectorAccess('P1', 'support', 'gmail', []);
  expect(calls[0]!.body).toEqual({ accounts: [] });
  expect(saved.revoked).toBeUndefined();
});
