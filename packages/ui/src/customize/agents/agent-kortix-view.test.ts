import { describe, expect, test } from 'bun:test';

import { agentRuleSetName } from '../connectors/detail/connector-tools';
import { operationsOutsideRole } from './agent-kortix-view';

const ops = [
  { id: 'sessions.list', action: 'project.read', exposure: 'agent' },
  { id: 'secrets.create', action: 'project.secret.write', exposure: 'agent' },
  { id: 'keys.create', action: 'token.create', exposure: 'agent' },
  { id: 'health.get', action: 'none', exposure: 'agent' },
  { id: 'billing.checkout', action: 'billing.write', exposure: 'human' },
];

describe('operationsOutsideRole', () => {
  test('no role bound: the default reaches every operation, nothing is locked', () => {
    expect(operationsOutsideRole(ops, null)).toBeNull();
  });
  test('a role locks the agent operations whose action it lacks', () => {
    expect([...operationsOutsideRole(ops, new Set(['project.secret.write']))!]).toEqual(['keys.create']);
  });
  test('reading the workspace and actionless operations are never locked; people-only operations are not listed', () => {
    const outside = operationsOutsideRole(ops, new Set())!;
    expect(outside.has('sessions.list')).toBe(false);
    expect(outside.has('health.get')).toBe(false);
    expect(outside.has('billing.checkout')).toBe(false);
  });
});

describe('agentRuleSetName', () => {
  test('an agent name that is a valid set name is used as is', () => {
    expect(agentRuleSetName('worker')).toBe('worker');
  });
  test('anything else becomes a valid set name', () => {
    expect(agentRuleSetName('Sales Bot')).toBe('sales-bot');
    expect(agentRuleSetName('__x')).toBe('x');
  });
});
