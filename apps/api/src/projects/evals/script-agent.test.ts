import { describe, expect, test } from 'bun:test';
import { scriptAgent } from './script-agent';

describe('eval script identity', () => {
  test('fresh workspaces use My Kortix for setup and reference solutions', () => {
    expect(scriptAgent(true, 'worker')).toBe('mykortix');
  });
  test('task images keep a declared sandbox agent outside fresh workspaces', () => {
    expect(scriptAgent(false, 'worker')).toBe('worker');
    expect(scriptAgent(false, 'default')).toBe('default');
  });
});
