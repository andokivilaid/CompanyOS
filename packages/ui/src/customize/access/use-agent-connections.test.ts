import { describe, expect, test } from 'bun:test';

import { accountsAfterGive, accountsAfterRemove, type ConnectionRow } from './use-agent-connections';

type Held = ConnectionRow['held'][number];

/** One agent × account row as `rowsOf` builds it. Synthetic ids only. */
function rowOf(connectionId: string, held: Held[], hasHiddenDefault = false): ConnectionRow {
  const mine = held.find((a) => a.connection_id === connectionId);
  return {
    key: `alpha:synthetic-crm:${connectionId}`,
    agent: 'alpha',
    slug: 'synthetic-crm',
    connectorName: 'Synthetic CRM',
    builtIn: false,
    connectionId,
    label: connectionId,
    identity: null,
    reach: 'shared',
    connection: null,
    policySet: mine?.policy_set ?? null,
    level: null,
    isDefault: mine?.default ?? false,
    siblings: Math.max(held.length - 1, 0),
    held,
    hasHiddenDefault,
    ruleSets: [],
  };
}

const account = (id: string, isDefault: boolean, policySet: string | null = null): Held => ({ connection_id: id, policy_set: policySet, default: isDefault });

describe('accountsAfterGive: the new account is the default only when the connector has none at all', () => {
  test('the agent holds nothing and nothing is hidden: the given account is the default', () => {
    expect(accountsAfterGive(rowOf('c-team', []), null)).toEqual([account('c-team', true)]);
  });

  test('the agent holds a default: the given account is added unmarked', () => {
    expect(accountsAfterGive(rowOf('c-team', [account('c-shared', true)]), 'read_only')).toEqual([account('c-shared', true), account('c-team', false, 'read_only')]);
  });

  test("another member's private account is the default (not shown): no default mark, so no 409", () => {
    expect(accountsAfterGive(rowOf('c-team', [], true), null)).toEqual([account('c-team', false)]);
    expect(accountsAfterGive(rowOf('c-team', [account('c-shared', false)], true), null)).toEqual([account('c-shared', false), account('c-team', false)]);
  });
});

describe('accountsAfterRemove: removing the default marks the next one; removing another never does', () => {
  test('removing the default: the first remaining account becomes the default', () => {
    const held = [account('c-shared', true), account('c-team', false, 'read_only')];
    expect(accountsAfterRemove(rowOf('c-shared', held))).toEqual([account('c-team', true, 'read_only')]);
  });

  test('removing a non-default account: the default stays as marked', () => {
    const held = [account('c-shared', true), account('c-team', false)];
    expect(accountsAfterRemove(rowOf('c-team', held))).toEqual([account('c-shared', true)]);
  });

  test("another member's private account is the default (not shown): removing a shown account marks nothing", () => {
    const held = [account('c-shared', false), account('c-team', false)];
    expect(accountsAfterRemove(rowOf('c-shared', held, true))).toEqual([account('c-team', false)]);
    expect(accountsAfterRemove(rowOf('c-team', [account('c-team', false)], true))).toEqual([]);
  });

  test('the held list itself is not changed', () => {
    const held = [account('c-shared', true), account('c-team', false)];
    accountsAfterRemove(rowOf('c-shared', held));
    expect(held).toEqual([account('c-shared', true), account('c-team', false)]);
  });
});
