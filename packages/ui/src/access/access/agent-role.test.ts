import type { IamRole, RoleAssignment } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { agentRoleOptions, agentRoleValue, agentRoleWrites } from './agent-role';

const PROJECT = 'p1';
const SA = 'sa-worker';

const row = (over: Partial<RoleAssignment>): RoleAssignment =>
  ({
    assignment_id: 'a1',
    account_id: 'acc',
    principal_type: 'service_account',
    principal_id: SA,
    role_id: 'r-manager',
    role_key: 'manager',
    role_is_system: true,
    scope_type: 'project',
    scope_id: PROJECT,
    object_type: null,
    object_id: null,
    expires_at: null,
    granted_by: null,
    source: 'manual',
    created_at: '',
    updated_at: '',
    ...over,
  }) as RoleAssignment;

const role = (key: string, resource_type: 'account' | 'project', is_system = true): IamRole =>
  ({ role_id: `r-${key}-${resource_type}`, key, name: key, description: null, resource_type, is_system }) as unknown as IamRole;

// The catalog in the server's order (`SYSTEM_ROLE_ORDER`), plus a guest role another workstream adds and a custom role.
const CATALOG = [
  role('manager', 'project'),
  role('member', 'project'),
  role('guest', 'project'),
  role('owner', 'account'),
  role('admin', 'account'),
  role('member', 'account'),
  role('agent-default', 'project'),
  role('agent-user', 'project'),
  role('folder-reader', 'project'),
  role('auditor', 'project', false),
];

describe('agentRoleOptions (AD86)', () => {
  test('every workspace role a person may hold, read from the catalog, the default first; no account role (owner, admin)', () => {
    expect(agentRoleOptions(CATALOG).map((r) => `${r.key}/${r.resource_type}`)).toEqual([
      'agent-default/project',
      'manager/project',
      'member/project',
      'guest/project',
      'auditor/project',
    ]);
  });
  test('no catalog yet: no options', () => {
    expect(agentRoleOptions(undefined)).toEqual([]);
  });
});

describe('agentRoleValue', () => {
  test('no role row with path_access on: member (the server fails closed); the agent-default row stays the default', () => {
    expect(agentRoleValue([], { pathAccess: true })).toEqual({ kind: 'builtin', role: 'member' });
    expect(agentRoleValue([row({ role_key: 'agent-default' })], { pathAccess: true })).toEqual({ kind: 'none' });
  });
  test('no role row: the default for agents', () => {
    expect(agentRoleValue([])).toEqual({ kind: 'none' });
  });
  test('the agent-default row reads as the default too', () => {
    expect(agentRoleValue([row({ role_key: 'agent-default' })])).toEqual({ kind: 'none' });
  });
  test('a built-in role row reads as that role, a custom one as its id', () => {
    expect(agentRoleValue([row({})])).toEqual({ kind: 'builtin', role: 'manager' });
    expect(agentRoleValue([row({ role_is_system: false, role_id: 'r-custom', role_key: 'auditor' })])).toEqual({
      kind: 'custom',
      roleId: 'r-custom',
    });
  });
});

describe('agentRoleWrites', () => {
  test('setting a role replaces every role row of this agent here with one project row', () => {
    const writes = agentRoleWrites([row({ assignment_id: 'old' })], { kind: 'builtin', role: 'member' }, SA, PROJECT);
    expect(writes.revoke).toEqual(['old']);
    expect(writes.create).toEqual({
      principal: { type: 'service_account', id: SA },
      scope: { type: 'project', id: PROJECT },
      roleKey: 'member',
    });
  });
  test('a custom role is named by id', () => {
    expect(agentRoleWrites([], { kind: 'custom', roleId: 'r-custom' }, SA, PROJECT).create).toMatchObject({ roleId: 'r-custom' });
  });
  test('the default removes the role rows and creates none', () => {
    expect(agentRoleWrites([row({ assignment_id: 'old' })], { kind: 'none' }, SA, PROJECT)).toEqual({ revoke: ['old'], create: null });
  });
  test('a row that already holds the role stays: the other rows go, and nothing is created', () => {
    const rows = [row({ assignment_id: 'm' }), row({ assignment_id: 'b', role_key: 'member' })];
    expect(agentRoleWrites(rows, { kind: 'builtin', role: 'member' }, SA, PROJECT)).toEqual({ revoke: ['m'], create: null });
    const withDefault = [row({ assignment_id: 'm' }), row({ assignment_id: 'd', role_key: 'agent-default' })];
    expect(agentRoleWrites(withDefault, { kind: 'none' }, SA, PROJECT, CATALOG)).toEqual({ revoke: ['m'], create: null });
  });
  test('a role given to an agent that holds agent-default: the server ends the agent-default row, so it is not revoked here', () => {
    const rows = [row({ assignment_id: 'd', role_key: 'agent-default' }), row({ assignment_id: 'm' })];
    expect(agentRoleWrites(rows, { kind: 'builtin', role: 'member' }, SA, PROJECT, CATALOG)).toEqual({
      revoke: ['m'],
      create: { principal: { type: 'service_account', id: SA }, scope: { type: 'project', id: PROJECT }, roleKey: 'member' },
    });
  });
  test('the same role again writes nothing', () => {
    expect(agentRoleWrites([row({})], { kind: 'builtin', role: 'manager' }, SA, PROJECT)).toEqual({ revoke: [], create: null });
  });
  test('an account custom role is written on the account, and every older row goes', () => {
    const catalog = [...CATALOG, role('reviewer', 'account', false)];
    const rows = [row({ assignment_id: 'p' }), row({ assignment_id: 'a', scope_type: 'account', scope_id: null, role_is_system: false, role_key: 'reviewer' })];
    const writes = agentRoleWrites(rows, { kind: 'custom', roleId: 'r-reviewer-account' }, SA, PROJECT, catalog);
    expect(writes.revoke).toEqual(['p', 'a']);
    expect(writes.create).toEqual({ principal: { type: 'service_account', id: SA }, scope: { type: 'account' }, roleId: 'r-reviewer-account' });
  });
  test('the default with a catalog writes the agent-default row, and nothing when only that row is there', () => {
    // The server ends every other role row when it writes agent-default: none is revoked here.
    expect(agentRoleWrites([row({ assignment_id: 'old' })], { kind: 'none' }, SA, PROJECT, CATALOG)).toEqual({
      revoke: [],
      create: {
        principal: { type: 'service_account', id: SA },
        scope: { type: 'project', id: PROJECT },
        roleKey: 'agent-default',
      },
    });
    // No row: the default writes its row (with path_access on, no row is member).
    expect(agentRoleWrites([], { kind: 'none' }, SA, PROJECT, CATALOG)).toEqual({
      revoke: [],
      create: { principal: { type: 'service_account', id: SA }, scope: { type: 'project', id: PROJECT }, roleKey: 'agent-default' },
    });
    expect(agentRoleWrites([row({ role_key: 'agent-default' })], { kind: 'none' }, SA, PROJECT, CATALOG)).toEqual({ revoke: [], create: null });
  });
});
