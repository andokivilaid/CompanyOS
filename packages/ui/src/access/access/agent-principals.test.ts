import { describe, expect, test } from 'bun:test';

import type { RoleAssignment } from '@kortix/sdk';

import {
  agentIdentityFor,
  agentRolesQueryKey,
  ceilingAssignments,
  projectAgentAssignmentsQueryKey,
} from './agent-principals';

describe('agent identity + ceiling assignment selection', () => {
  const row = (over: Partial<RoleAssignment>): RoleAssignment => ({
    assignment_id: 'a',
    account_id: 'acct',
    principal_type: 'service_account',
    principal_id: 'sa_1',
    role_id: 'r',
    role_key: 'member',
    role_is_system: true,
    scope_type: 'project',
    scope_id: 'p_1',
    object_type: null,
    object_id: null,
    expires_at: null,
    granted_by: null,
    source: 'manual',
    created_at: '',
    updated_at: '',
    ...over,
  });

  test('agentIdentityFor matches project AND agent name', () => {
    const ids = [
      { service_account_id: 'sa_1', name: 'x', project_id: 'p_1', agent_name: 'ops' },
      { service_account_id: 'sa_2', name: 'y', project_id: 'p_2', agent_name: 'ops' },
    ];
    expect(agentIdentityFor(ids, 'p_2', 'ops')?.service_account_id).toBe('sa_2');
    expect(agentIdentityFor(ids, 'p_1', 'other')).toBeNull();
  });

  test('ceilingAssignments keeps role rows for that service account at this project or the account', () => {
    const rows = [
      row({ assignment_id: 'keep-project' }),
      row({ assignment_id: 'keep-account', scope_type: 'account', scope_id: null }),
      row({ assignment_id: 'other-project', scope_id: 'p_2' }),
      row({ assignment_id: 'object', object_type: 'agent', object_id: 'ops' }),
      row({ assignment_id: 'other-sa', principal_id: 'sa_9' }),
      row({ assignment_id: 'user', principal_type: 'user' }),
    ];
    expect(ceilingAssignments(rows, 'sa_1', 'p_1').map((r) => r.assignment_id)).toEqual([
      'keep-project',
      'keep-account',
    ]);
  });
});

describe('agentRolesQueryKey / projectAgentAssignmentsQueryKey — shared cache slots', () => {
  // `access-projects-tab.tsx` prefetches these two keys as soon as
  // `canManageRoles`/`accountId`/`projectId` are known, well before
  // `ProjectAgentAccessList` mounts (it waits on `accessQuery` to settle
  // first). The prefetch is only an accelerator if it lands in the EXACT
  // slot `useAgentIdentities`/`useProjectAgentAssignments`/the inline
  // `rolesQuery` in `project-agent-access-list.tsx` read — these tests pin
  // that shape so a future edit to either side cannot drift silently.
  test('agentRolesQueryKey is a stable, account-scoped tuple', () => {
    expect(agentRolesQueryKey('acc-1')).toEqual(['iam-roles', 'acc-1']);
    expect(agentRolesQueryKey('acc-1')).toEqual(agentRolesQueryKey('acc-1'));
    expect(agentRolesQueryKey('acc-1')).not.toEqual(agentRolesQueryKey('acc-2'));
  });

  test('projectAgentAssignmentsQueryKey is scoped by account AND project', () => {
    expect(projectAgentAssignmentsQueryKey('acc-1', 'proj-1')).toEqual([
      'iam-assignments',
      'acc-1',
      'service_account',
      'proj-1',
    ]);
    expect(projectAgentAssignmentsQueryKey('acc-1', 'proj-1')).not.toEqual(
      projectAgentAssignmentsQueryKey('acc-1', 'proj-2'),
    );
    expect(projectAgentAssignmentsQueryKey('acc-1', 'proj-1')).not.toEqual(
      projectAgentAssignmentsQueryKey('acc-2', 'proj-1'),
    );
  });
});
