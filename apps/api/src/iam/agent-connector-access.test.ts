import { describe, expect, test } from 'bun:test';
import type { AgentConnectorAccessEntry, AgentGrant } from '@kortix/db';
import { accessEntriesFor, accessPolicySet, pickAccessAccount, withConnectorAccess } from './agent-connector-access';
import { agentMayUseConnector, agentPolicySet } from './agent-scope';

const SALES = '11111111-1111-4111-8111-111111111111';
const MARKO = '22222222-2222-4222-8222-222222222222';

const entries: AgentConnectorAccessEntry[] = [
  { slug: 'gmail', connectionId: SALES, policySet: 'send', isDefault: true },
  { slug: 'gmail', connectionId: MARKO, policySet: 'read_only', isDefault: false },
  { slug: 'kortix', connectionId: null, policySet: 'careful', isDefault: true },
];
const grant: AgentGrant = { agent: 'worker', permissions: 'all', connectors: ['linear'], connectorAccess: entries };

describe('a connector the agent has access rows for', () => {
  test('is granted whatever the kortix.yaml list says', () => {
    expect(agentMayUseConnector(grant, 'gmail')).toBe(true);
    expect(agentMayUseConnector(grant, 'linear')).toBe(true);
    expect(agentMayUseConnector(grant, 'slack')).toBe(false);
  });
  test('without an account named, runs under the default row’s rule set', () => {
    expect(agentPolicySet(grant, 'gmail')).toBe('send');
    expect(agentPolicySet(grant, 'kortix')).toBe('careful');
  });
  test('each account runs under its own rule set; an account not given has none', () => {
    expect(accessPolicySet(grant, 'gmail', SALES)).toEqual({ given: true, policySet: 'send' });
    expect(accessPolicySet(grant, 'gmail', MARKO)).toEqual({ given: true, policySet: 'read_only' });
    expect(accessPolicySet(grant, 'gmail', '33333333-3333-4333-8333-333333333333')).toEqual({ given: false });
    expect(accessPolicySet(grant, 'linear', null)).toBeNull();
  });
});

describe('pickAccessAccount', () => {
  const accounts = [
    { connectionId: SALES, label: 'Sales team' },
    { connectionId: MARKO, label: "Marko's inbox" },
  ];
  const gmail = accessEntriesFor(grant, 'gmail');
  test('no account named: the default row', () => {
    expect(pickAccessAccount(gmail, null, accounts)).toEqual({ kind: 'one', connectionId: SALES });
  });
  test('an account named by label or id: that row, only if it was given', () => {
    expect(pickAccessAccount(gmail, "marko's inbox", accounts)).toEqual({ kind: 'one', connectionId: MARKO });
    expect(pickAccessAccount(gmail, SALES, accounts)).toEqual({ kind: 'one', connectionId: SALES });
    expect(pickAccessAccount(gmail, 'Ops', [...accounts, { connectionId: 'x', label: 'Ops' }])).toEqual({ kind: 'not_given' });
  });
  test('several rows and no default: the call must name one', () => {
    const noDefault = gmail.map((e) => ({ ...e, isDefault: false }));
    expect(pickAccessAccount(noDefault, null, accounts)).toEqual({ kind: 'ambiguous' });
    expect(pickAccessAccount(noDefault.slice(0, 1), null, accounts)).toEqual({ kind: 'one', connectionId: SALES });
  });
});

describe('withConnectorAccess', () => {
  test('joins the rows onto the grant; no rows leaves the grant as it was', () => {
    const plain: AgentGrant = { agent: 'worker', permissions: 'all', connectors: 'all' };
    expect(withConnectorAccess(plain, [])).toBe(plain);
    expect(withConnectorAccess(plain, entries).connectorAccess).toEqual(entries);
    expect(withConnectorAccess(null, entries)).toBeNull();
  });
});
