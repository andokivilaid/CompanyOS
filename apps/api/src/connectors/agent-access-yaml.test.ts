import { describe, expect, test } from 'bun:test';

import { revokeConnectorGrant } from './agent-access-yaml';

describe('revokeConnectorGrant: a removal changes the accounts and the grant in one version (A7.7)', () => {
  test('the last account gone: the connector leaves the list', () => {
    const block: Record<string, unknown> = { connectors: ['gmail', 'slack'] };
    expect(revokeConnectorGrant(block, 'gmail', ['gmail', 'slack', 'linear'])).toBe(true);
    expect(block.connectors).toEqual(['slack']);
  });

  test('`all` becomes every other connector of the workspace', () => {
    const block: Record<string, unknown> = { connectors: 'all' };
    expect(revokeConnectorGrant(block, 'gmail', ['gmail', 'slack', 'linear'])).toBe(true);
    expect(block.connectors).toEqual(['slack', 'linear']);
  });

  test('an account still on the connector (one the saver cannot see) keeps the grant', () => {
    const block: Record<string, unknown> = { connectors: ['gmail'], accounts: { gmail: [{ account: 'Private inbox', owner: 'u-other' }] } };
    expect(revokeConnectorGrant(block, 'gmail', ['gmail'])).toBe(false);
    expect(block.connectors).toEqual(['gmail']);
  });

  test('a connector the list does not name, or no list: nothing changes', () => {
    const listed: Record<string, unknown> = { connectors: ['slack'] };
    expect(revokeConnectorGrant(listed, 'gmail', ['gmail', 'slack'])).toBe(false);
    expect(listed.connectors).toEqual(['slack']);
    const none: Record<string, unknown> = {};
    expect(revokeConnectorGrant(none, 'gmail', ['gmail'])).toBe(false);
    expect('connectors' in none).toBe(false);
  });
});
