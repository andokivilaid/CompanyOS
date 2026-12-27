import { describe, expect, test } from 'bun:test';
import type { AgentConfigBlock } from '@kortix/sdk';

import { declaredAccessRows } from './declared-access';

const own = { description: 'Synthetic own rules.', policies: [{ match: 'send_*', action: 'block' as const }, { match: '*', action: 'always_run' as const }] };
const block: AgentConfigBlock = {
  connectors: ['gmail', 'slack'],
  policy_sets: { kortix: own, slack: 'read_only', gmail: own },
  accounts: {
    gmail: [
      { account: 'Sales team', policy_set: 'own' },
      { account: 'Inbox', owner: '00000000-0000-4000-8000-000000000001', policy_set: 'triage', default: true },
      { account: 'Support' },
    ],
  },
};

describe('declaredAccessRows: what the agent block says, read-only', () => {
  test('each account in order, with owner, rule set and the marked default', () => {
    const rows = declaredAccessRows(block, { accounts: true }).filter((row) => row.slug === 'gmail');
    expect(rows.map((row) => [row.account, row.private, row.rules, row.isDefault])).toEqual([
      ['Sales team', false, { kind: 'own', count: 2 }, false],
      ['Inbox', true, { kind: 'set', name: 'triage' }, true],
      ['Support', false, { kind: 'base' }, false],
    ]);
  });

  test('an inline set no listed account names gets its own row; a set name does not', () => {
    const rows = declaredAccessRows(block, { accounts: true });
    expect(rows.filter((row) => row.account === null).map((row) => [row.slug, row.rules])).toEqual([['kortix', { kind: 'own', count: 2 }]]);
  });

  test('without path access the accounts have no effect and are not listed; the inline sets still are', () => {
    const rows = declaredAccessRows(block, { accounts: false });
    expect(rows.map((row) => [row.slug, row.account, row.rules])).toEqual([
      ['kortix', null, { kind: 'own', count: 2 }],
      ['gmail', null, { kind: 'own', count: 2 }],
    ]);
  });

  test('one account is the default without a mark; none marked of several: the first', () => {
    const single = declaredAccessRows({ accounts: { gmail: [{ account: 'Inbox' }] } }, { accounts: true });
    expect(single.map((row) => row.isDefault)).toEqual([false]);
    const unmarked = declaredAccessRows({ accounts: { gmail: [{ account: 'A' }, { account: 'B' }] } }, { accounts: true });
    expect(unmarked.map((row) => row.isDefault)).toEqual([true, false]);
  });

  test('a block from an older server, or with nothing declared, has no rows', () => {
    expect(declaredAccessRows({ policy_sets: { slack: 'read_only' } }, { accounts: true })).toEqual([]);
    expect(declaredAccessRows({}, { accounts: true })).toEqual([]);
  });
});
