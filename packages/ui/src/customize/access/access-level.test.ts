import { describe, expect, test } from 'bun:test';

import { customSetName, levelOfSet } from './access-level';

describe('levelOfSet', () => {
  test('the shared presets and an agent’s own picks on one account', () => {
    expect(levelOfSet('read-access', 'worker', 'Sales team')).toBe('read');
    expect(levelOfSet('full-access', 'worker', 'Sales team')).toBe('full');
    expect(levelOfSet('worker-sales-team', 'worker', 'Sales team')).toBe('custom');
  });
  test('the agent’s own set inline in its YAML block (@<agent>) is its own picks; another agent’s is not', () => {
    expect(levelOfSet('@worker', 'worker', 'Sales team')).toBe('custom');
    expect(levelOfSet('@worker', 'worker', null)).toBe('custom');
    expect(levelOfSet('@scout', 'worker', 'Sales team')).toBeNull();
  });
  test('another agent’s picks, a hand-named set and no set are not a level', () => {
    expect(levelOfSet('worker-sales-team', 'scout', 'Sales team')).toBeNull();
    expect(levelOfSet('triage', 'worker', 'Sales team')).toBeNull();
    expect(levelOfSet(null, 'worker', 'Sales team')).toBeNull();
  });
});

describe('customSetName', () => {
  test('agent and account as one valid set name', () => {
    expect(customSetName('worker', 'Sales team')).toBe('worker-sales-team');
    expect(customSetName('Sales Bot', 'Support / EU')).toBe('sales-bot-support-eu');
  });
});
