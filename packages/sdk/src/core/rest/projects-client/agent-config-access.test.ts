/**
 * An agent's own rule set inline and the accounts it runs as, on the public
 * wire type of the agent config (Drive-style access, decisions AD41 and AD42).
 * The server serves `agents.<a>.policy_sets.<slug>` as a set name or as the
 * set itself (`{ description?, policies }`), and `agents.<a>.accounts.<slug>`
 * as the accounts the agent runs as there. The file fails `tsc` if either
 * shape is missing, and a block from a server released before both still
 * type-checks (absent = none). Every value is synthetic.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { configureKortix } from '../../http/config';
import { type AgentConfigAccount, type AgentConfigBlock, type AgentConfigInlinePolicySet, getAgentConfig, updateAgentConfig } from './agent-config';

describe('AgentConfigBlock: inline rule sets and accounts', () => {
  test('policy_sets takes a set name or the inline set, per connector', () => {
    const own: AgentConfigInlinePolicySet = {
      description: 'Synthetic own rules.',
      policies: [
        { match: '@agents', action: 'block' },
        { match: 'send_*', action: 'require_approval', conditions: [{ arg: 'to', match: '*@example.test', negate: true }] },
      ],
    };
    const block: AgentConfigBlock = { policy_sets: { slack: 'read_only', kortix: own } };
    expect(block.policy_sets?.slack).toBe('read_only');
    expect(block.policy_sets?.kortix).toEqual(own);
  });

  test('accounts lists the accounts per connector: label, owner, rule set, default', () => {
    const shared: AgentConfigAccount = { account: 'Sales team', policy_set: 'send', default: true };
    const mine: AgentConfigAccount = { account: 'Inbox', owner: '00000000-0000-4000-8000-000000000001', policy_set: 'own' };
    const base: AgentConfigAccount = { account: 'Support' };
    const block: AgentConfigBlock = { accounts: { gmail: [shared, mine, base] } };
    expect(block.accounts?.gmail?.map((entry) => entry.account)).toEqual(['Sales team', 'Inbox', 'Support']);
  });

  test('a block from a server released before both keys still type-checks', () => {
    const older: AgentConfigBlock = { policy_sets: { slack: 'read_only' } };
    expect(older.accounts).toBeUndefined();
  });
});

describe('a read sent back keeps the inline set and the accounts', () => {
  const realFetch = globalThis.fetch;
  const puts: unknown[] = [];
  const served: AgentConfigBlock = {
    connectors: ['gmail'],
    policy_sets: { gmail: { policies: [{ match: 'send_*', action: 'block' }] }, slack: 'read_only' },
    accounts: { gmail: [{ account: 'Inbox', owner: '00000000-0000-4000-8000-000000000001', policy_set: 'own', default: true }] },
  };
  beforeEach(() => {
    puts.length = 0;
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'token' });
    globalThis.fetch = mock(async (_url: unknown, options: RequestInit = {}) => {
      if (options.method === 'PUT') puts.push(JSON.parse(String(options.body)));
      const body = options.method === 'PUT' ? { ok: true, agent: 'worker', schema_version: 3, block: served } : { agent: 'worker', schema_version: 3, editable: true, default_agent: null, block: served };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('getAgentConfig then updateAgentConfig: the PUT body carries both unchanged', async () => {
    const read = await getAgentConfig('project-1', 'worker');
    expect(read.block?.accounts).toEqual(served.accounts);
    await updateAgentConfig('project-1', 'worker', read.block!);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ policy_sets: served.policy_sets, accounts: served.accounts });
  });
});
