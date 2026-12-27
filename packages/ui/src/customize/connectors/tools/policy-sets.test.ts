import { describe, expect, test } from 'bun:test';

import { agentBlockFile, isAgentOwnStoredSet, policySetNameProblem, ruleSetsForAgent, supportsPolicySets } from './policy-sets';

describe('supportsPolicySets', () => {
  test('a manifest connector supports sets', () => {
    expect(supportsPolicySets('composio')).toBe(true);
    expect(supportsPolicySets('mcp')).toBe(true);
  });
  test('channel and computer connectors do not', () => {
    expect(supportsPolicySets('channel')).toBe(false);
    expect(supportsPolicySets('Computer')).toBe(false);
  });
});

describe('policySetNameProblem', () => {
  test('a valid new name passes', () => {
    expect(policySetNameProblem('read_only', ['outreach'])).toBeNull();
  });
  test('base is reserved', () => {
    expect(policySetNameProblem('base', [])).toBe('invalid');
  });
  test('upper case, spaces and an empty name are invalid', () => {
    expect(policySetNameProblem('Read only', [])).toBe('invalid');
    expect(policySetNameProblem('', [])).toBe('invalid');
  });
  test('a name the connector already has is taken', () => {
    expect(policySetNameProblem('outreach', ['outreach'])).toBe('taken');
  });
  test('keeping the current name on rename is not a clash', () => {
    expect(policySetNameProblem('outreach', ['outreach'], 'outreach')).toBeNull();
  });
});

describe('an agent\'s own set inline in its YAML block, stored as @<agent>', () => {
  test('only the named agent\'s @ set is its own; with no agent, every @ set is one', () => {
    expect(isAgentOwnStoredSet('@worker', 'worker')).toBe(true);
    expect(isAgentOwnStoredSet('@scout', 'worker')).toBe(false);
    expect(isAgentOwnStoredSet('@scout')).toBe(true);
    expect(isAgentOwnStoredSet('worker', 'worker')).toBe(false);
    expect(isAgentOwnStoredSet(null, 'worker')).toBe(false);
  });
  test('an agent sees the shared sets and its own @ set, never another agent\'s', () => {
    const stored = ['read-access', '@worker', 'triage', '@scout'];
    expect(ruleSetsForAgent(stored, 'worker')).toEqual(['read-access', '@worker', 'triage']);
    expect(ruleSetsForAgent(stored, null)).toEqual(['read-access', 'triage']);
  });
  test('the block lives in agents/<name>.yaml with path access on, else in kortix.yaml', () => {
    expect(agentBlockFile('worker', true)).toBe('agents/worker.yaml');
    expect(agentBlockFile('worker', false)).toBe('kortix.yaml');
  });
});
