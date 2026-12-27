import { expect, test } from 'bun:test';
import { runComposioAction, type CallInput, type GatewayConnector, type GatewayDeps } from './gateway';

const input: CallInput = {
  projectId: 'synthetic-project', accountId: 'synthetic-account',
  subject: { userId: 'synthetic-user', groupIds: [] },
  connectorSlug: 'synthetic-mail', actionPath: 'send', sessionId: 'caller-session',
};
const connector: GatewayConnector = {
  connectorId: 'synthetic-connector', slug: 'synthetic-mail', provider: 'composio', baseUrl: null,
  auth: { type: 'none', in: 'header', name: null, prefix: null }, hasAuth: true,
  credentialMode: 'shared', enabled: true, connectionId: 'server-connection',
};
test('provider execution uses the persisted provider session, never the caller session, including absent metadata', async () => {
  const received: Array<Parameters<NonNullable<GatewayDeps['executeComposio']>>[0]> = [];
  const deps: GatewayDeps = {
    loadConnectorBySlug: async () => connector, loadAction: async () => null,
    resolveCredential: async () => null, loadPolicies: async () => [],
    loadProjectPolicies: async () => [], loadDefaultMode: async () => 'allow_all',
    recordExecution: async () => null,
    fetchImpl: async () => ({ status: 200, ok: true, text: async () => '{}' }),
    executeComposio: async (value) => { received.push(value); return { ok: true, status: 200, data: {} }; },
  };
  const binding = { kind: 'composio', toolkit: 'gmail', toolSlug: 'GMAIL_GET_DRAFT' } as const;
  const signal = new AbortController().signal;
  await runComposioAction(deps, input, { ...connector, connectionMetadata: { session_id: 'provider-session', connected_account_id: 'provider-account' } }, binding, { draft_id: 'draft' }, { type: 'object' }, signal);
  await runComposioAction(deps, input, connector, binding, {});
  expect(received[0]).toEqual({ projectId: 'synthetic-project', connectorSlug: 'synthetic-mail', connectionId: 'server-connection', sessionId: 'provider-session', connectedAccountId: 'provider-account', toolkit: 'gmail', toolSlug: 'GMAIL_GET_DRAFT', args: { draft_id: 'draft' }, inputSchema: { type: 'object' }, signal });
  expect(received[1]?.sessionId).toBeNull();
  expect(received[1]?.connectedAccountId).toBeNull();
  expect(received[1]).not.toHaveProperty('signal');
  await expect(runComposioAction(deps, input, { ...connector, connectionId: null }, binding, {})).rejects.toThrow('composio_connection_missing');
});
