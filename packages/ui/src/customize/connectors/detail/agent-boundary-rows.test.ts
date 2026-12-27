import { describe, expect, test } from 'bun:test';

import { boundaryChoice, namedAgents } from './agent-boundary-rows';

describe('agent boundary rows', () => {
  const agents = [{ name: 'Sales' }, { name: 'support' }];

  test('a key reads its rule case-insensitively, else the default', () => {
    expect(boundaryChoice([{ match: '@Agents', action: 'block' }], '@agents')).toBe('block');
    expect(boundaryChoice([], '@self')).toBe('default');
  });

  test('named agents follow kortix.yaml order; a name it no longer declares stays, last', () => {
    const rules = [
      { match: '@agents.gone', action: 'block' as const },
      { match: '@agents.support', action: 'always_run' as const },
      { match: '@agents.sales', action: 'always_run' as const },
      { match: '@agents', action: 'block' as const },
      { match: 'secrets.set', action: 'block' as const },
    ];
    expect(namedAgents(rules, agents)).toEqual(['sales', 'support', 'gone']);
  });

  test('configure and call rules are separate lists: each reads only its own prefix', () => {
    const rules = [
      { match: '@agents.sales', action: 'always_run' as const },
      { match: '@call.support', action: 'block' as const },
      { match: '@call', action: 'always_run' as const },
    ];
    expect(namedAgents(rules, agents)).toEqual(['sales']);
    expect(namedAgents(rules, agents, '@call')).toEqual(['support']);
    expect(boundaryChoice(rules, '@call')).toBe('always_run');
  });
});
