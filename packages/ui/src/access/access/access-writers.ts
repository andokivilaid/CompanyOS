// The one set of requests that write a person's or a group's access. The
// access dialog (`access-dialog.tsx`) and an agent's own dialog
// (`access-dialog-agent.tsx`) both call these, so the same choice sends the
// same request from either.

import {
  attachGroupToProject,
  createAssignment,
  isInviteSent,
  listAssignments,
  revokeAssignment,
  updateProjectAccess,
  updateProjectGroupGrant,
  type ProjectRole,
} from '@kortix/sdk';

import type { RoleValue } from './role-select';

/** The system role an OBJECT assignment carries. It grants nothing on its own —
 *  it marks "this principal may reach this object", and the principal's real
 *  role decides what they may do with it (`apps/api/src/iam/authorize.ts`). */
const OBJECT_ASSIGNMENT_ROLE_KEY = 'agent-user';

export type GranteeType = 'member' | 'group';

/** `member` / `group` here is `user` / `group` in the assignment store. */
const principalKind = (type: GranteeType) => (type === 'member' ? 'user' : 'group');

/** Bind a custom role. One row, at one scope. */
export function assignCustomRole(
  accountId: string,
  type: GranteeType,
  principalId: string,
  roleId: string,
  projectScopeId: string | null,
  expiresIso: string | undefined,
) {
  return createAssignment(accountId, {
    principal: { type: principalKind(type), id: principalId },
    roleId,
    scope: projectScopeId ? { type: 'project', id: projectScopeId } : { type: 'account' },
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
  });
}

/** Give a person, a group, or everyone in the project (`project`) the use of
 *  ONE agent. Idempotent server-side: granting again sets the new expiry on
 *  the same row. */
export function assignAgent(
  accountId: string,
  type: GranteeType | 'project',
  principalId: string,
  projectId: string,
  agentId: string,
  expiresIso: string | undefined,
) {
  return createAssignment(accountId, {
    principal: { type: type === 'project' ? 'project' : principalKind(type), id: principalId },
    roleKey: OBJECT_ASSIGNMENT_ROLE_KEY,
    scope: { type: 'project', id: projectId },
    object: { type: 'agent', id: agentId },
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
  });
}

/** Take one agent away. The assignment id is read back from the canonical
 *  store rather than from the legacy grant row, so this stays correct once
 *  the compatibility views are dropped. */
export async function unassignAgent(
  accountId: string,
  type: GranteeType,
  principalId: string,
  projectId: string,
  agentId: string,
) {
  const rows = await listAssignments(accountId, {
    principalType: principalKind(type),
    principalId,
    scopeType: 'project',
    scopeId: projectId,
    objectType: 'agent',
    objectId: agentId,
  });
  for (const row of rows) await revokeAssignment(accountId, row.assignment_id);
}

/** Drop the principal's existing custom-role assignment at this scope.
 *  `knownAssignmentId` is the row the roster handed us; without it, fall back
 *  to a filtered read so an older cached row cannot strand a grant. */
export async function revokeCustomRole(
  accountId: string,
  type: GranteeType,
  principalId: string,
  projectScopeId: string | null,
  knownAssignmentId: string | undefined,
) {
  if (knownAssignmentId) {
    await revokeAssignment(accountId, knownAssignmentId);
    return;
  }
  const rows = await listAssignments(accountId, {
    principalType: principalKind(type),
    principalId,
    scopeType: projectScopeId ? 'project' : 'account',
    ...(projectScopeId ? { scopeId: projectScopeId } : {}),
  });
  for (const row of rows.filter((r) => !r.role_is_system && !r.object_type)) {
    await revokeAssignment(accountId, row.assignment_id);
  }
}

/** Put a person or a group in the workspace with a role, then give them the agents. */
export async function grantInProject(
  accountId: string,
  projectId: string,
  grantee: { type: GranteeType; id: string },
  access: { builtin: ProjectRole; roleId: string | null; expiresIso: string | undefined; agentIds: readonly string[] },
) {
  const { builtin, roleId, expiresIso, agentIds } = access;
  if (grantee.type === 'group') await attachGroupToProject(projectId, grantee.id, builtin, expiresIso);
  else await updateProjectAccess(projectId, grantee.id, builtin);
  if (roleId) await assignCustomRole(accountId, grantee.type, grantee.id, roleId, projectId, expiresIso);
  for (const agentId of agentIds) {
    await assignAgent(accountId, grantee.type, grantee.id, projectId, agentId, expiresIso);
  }
}

/** Change the workspace role (or its expiry) a person or a group already has.
 *  Without `expiryChanged` the stored expiry stays; a custom role is written
 *  again, so its `expiresIso` must then be the one it has now. */
export async function changeProjectRole(
  accountId: string,
  projectId: string,
  grantee: { type: GranteeType; id: string },
  change: {
    current: RoleValue;
    currentAssignmentId?: string;
    builtin: ProjectRole;
    roleId: string | null;
    roleChanged: boolean;
    expiryChanged: boolean;
    expiresIso: string | undefined;
  },
) {
  const { current, builtin, roleId, roleChanged, expiryChanged, expiresIso } = change;
  if (grantee.type === 'group') {
    if (roleChanged || expiryChanged) {
      await updateProjectGroupGrant(projectId, grantee.id, builtin, expiryChanged ? (expiresIso ?? null) : undefined);
    }
  } else if (roleChanged) {
    await updateProjectAccess(projectId, grantee.id, builtin);
  }
  // Custom-role diff. A changed roleId (or a changed expiry on a custom role)
  // is delete-then-create so the row always matches the draft exactly.
  if (roleChanged || (expiryChanged && roleId)) {
    if (current.kind === 'custom') {
      await revokeCustomRole(accountId, grantee.type, grantee.id, projectId, change.currentAssignmentId);
    }
    if (roleId) await assignCustomRole(accountId, grantee.type, grantee.id, roleId, projectId, expiresIso);
  }
}

/** The link of an invite that was created but whose email did not go out: the
 *  person who invited hands it over. Undefined when every email went out. */
export function undeliveredInviteUrl(results: readonly PromiseSettledResult<unknown>[]): string | undefined {
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    const value = result.value as { invite_url?: string; email_sent?: boolean } | null | undefined;
    if (!value) continue;
    const undelivered = isInviteSent(value as never)
      ? !value.email_sent
      : value.invite_url != null && value.email_sent === false;
    if (undelivered) return value.invite_url ?? '';
  }
  return undefined;
}
