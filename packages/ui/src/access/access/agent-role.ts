'use client';

/**
 * An agent's role: the most it can reach, set like a person's role (AD86).
 * Members lists it beside each person, and the agent page's Kortix view
 * changes it.
 *
 * Stored as one role assignment on the agent's service account: at the
 * workspace's project, or on the account for an account custom role. No
 * agent holds a built-in account role (owner, admin). `agent-default`
 * ("Default for agents") is every permission an agent may hold. Without
 * `path_access` no row reads the same; with it on, an agent with no row is a
 * member (the server fails closed). What an agent does within its role is decided by its rules
 * on each connector (Allow, Ask, Block); people-only actions always ask.
 * Enforcement is server-side (`apps/api/src/iam/agent-principal.ts`).
 */

import {
  createAssignment,
  revokeAssignment,
  type AgentIdentity,
  type AssignmentInput,
  type IamRole,
  type ProjectRole,
  type RoleAssignment,
} from '@kortix/sdk';
import { invalidatePermissionProbes, useFeatureFlag } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import type { UiTranslator } from '../../i18n';
import {
  agentIdentitiesQueryKey,
  ceilingAssignments,
  projectAgentAssignmentsQueryKey,
  useAgentIdentities,
  useProjectAgentAssignments,
} from './agent-principals';
import {
  ACCOUNT_ROLE_DESCRIPTORS,
  PROJECT_ROLE_DESCRIPTORS,
  builtinRole,
  builtinRoleLabel,
  customRole,
  ROLE_NONE,
  roleValuesEqual,
  useAccountRoles,
  type RoleValue,
} from './role-select';

/** The system role of an agent nobody gave a role (AD86): every permission an agent may hold. */
export const AGENT_DEFAULT_ROLE_KEY = 'agent-default';

/** System roles that only name an object grant (a folder, an agent), never a workspace role. */
const isObjectGrantRole = (role: Pick<IamRole, 'key' | 'is_system'>) =>
  role.is_system && (role.key === 'agent-user' || role.key.startsWith('folder-'));

/**
 * The roles an agent may hold (AD86), read from the account's role catalog in
 * its order, never a fixed list: "Default for agents" first, then every
 * workspace role a person may hold, custom roles included. Left out: the
 * built-in account roles (owner, admin and the account `member` row, which is
 * membership): only a person holds one, and the server refuses them for an
 * agent (400). Also the roles that only name an object grant.
 */
export function agentRoleOptions(roles: readonly IamRole[] | undefined): IamRole[] {
  const usable = (roles ?? []).filter(
    (role) => !isObjectGrantRole(role) && !(role.is_system && role.resource_type === 'account'),
  );
  const fallback = usable.find((role) => role.is_system && role.key === AGENT_DEFAULT_ROLE_KEY);
  return fallback ? [fallback, ...usable.filter((role) => role !== fallback)] : usable;
}

/** The catalog role a value names: a custom role by id, a built-in by key (the workspace scope first), the default by its key. */
export function agentRoleOf(value: RoleValue, roles: readonly IamRole[] | undefined): IamRole | undefined {
  const all = roles ?? [];
  if (value.kind === 'custom') return all.find((role) => role.role_id === value.roleId);
  const key = value.kind === 'builtin' ? value.role : AGENT_DEFAULT_ROLE_KEY;
  const system = all.filter((role) => role.is_system && role.key === key);
  return system.find((role) => role.resource_type === 'project') ?? system[0];
}

/**
 * The role an agent's role rows give it: the `agent-default` row = the
 * default for agents. No row: the default too, but with `path_access` on a
 * member (the server reads an agent with no role so, fail closed).
 */
export function agentRoleValue(rows: readonly RoleAssignment[], opts: { pathAccess?: boolean } = {}): RoleValue {
  const first = rows.find((row) => !(row.role_is_system && row.role_key === AGENT_DEFAULT_ROLE_KEY)) ?? null;
  if (!first) return opts.pathAccess && rows.length === 0 ? builtinRole('member') : ROLE_NONE;
  return first.role_is_system ? builtinRole(first.role_key as ProjectRole) : customRole(first.role_id);
}

/**
 * The display name of an agent's role, or null for the default (the caller
 * names it "Default for agents"). A built-in role reads as a person's does,
 * any other role by its catalog name.
 */
export function agentRoleLabel(value: RoleValue, roles: readonly IamRole[] | undefined, t?: UiTranslator): string | null {
  if (value.kind === 'none') return null;
  if (value.kind === 'builtin') {
    if (Object.hasOwn(PROJECT_ROLE_DESCRIPTORS, value.role)) return builtinRoleLabel('project', value.role, t);
    if (Object.hasOwn(ACCOUNT_ROLE_DESCRIPTORS, value.role)) return builtinRoleLabel('account', value.role, t);
    return agentRoleOf(value, roles)?.name ?? value.role;
  }
  return agentRoleOf(value, roles)?.name ?? null;
}

/**
 * What changing an agent's role writes: one row of the role, on the account
 * for an account role, else at the project, then revoke every other role row
 * it holds here (an account row too: an agent's service account belongs to
 * one workspace). A row that already holds the role stays, and nothing is
 * created. The default writes the `agent-default` row when the catalog holds
 * it (none otherwise). The caller creates before it revokes: an agent with a
 * role never holds none in between. `agent-default` is exclusive on the
 * server: creating it ends every other role row, and creating another role
 * ends the `agent-default` rows, so neither is revoked here (a second revoke
 * would answer 404).
 */
export function agentRoleWrites(
  rows: readonly RoleAssignment[],
  next: RoleValue,
  serviceAccountId: string,
  projectId: string,
  roles?: readonly IamRole[],
): { revoke: string[]; create: AssignmentInput | null } {
  const current = agentRoleValue(rows);
  // The agent-default row is there already. With no row, the default writes it: with `path_access` on, no row is member.
  const onlyDefaultRows = rows.length > 0 && rows.every((row) => row.role_is_system && row.role_key === AGENT_DEFAULT_ROLE_KEY);
  if (next.kind === 'none' && onlyDefaultRows) return { revoke: [], create: null };
  if (rows.length === 1 && roleValuesEqual(current, next)) return { revoke: [], create: null };
  const principal = { type: 'service_account' as const, id: serviceAccountId };
  const role = roles ? agentRoleOf(next, roles) : undefined;
  const scope =
    role?.resource_type === 'account' ? { type: 'account' as const } : { type: 'project' as const, id: projectId };
  const create: AssignmentInput | null =
    next.kind === 'builtin'
      ? { principal, scope, roleKey: next.role }
      : next.kind === 'custom'
        ? { principal, scope, roleId: next.roleId }
        : role
          ? { principal, scope, roleKey: AGENT_DEFAULT_ROLE_KEY }
          : null;
  // A second row of one role at one scope is refused (409): the row already there stays.
  const kept = rows.find((r) => r.scope_type === scope.type && roleValuesEqual(agentRoleValue([r]), next) && (next.kind !== 'none' || create !== null));
  const created = kept ? null : create;
  const isDefaultRow = (r: RoleAssignment) => r.role_is_system && r.role_key === AGENT_DEFAULT_ROLE_KEY;
  // The server ends what a created row makes exclusive: every other row for agent-default, the agent-default rows for a role.
  const endedByCreate = (r: RoleAssignment) => created !== null && (created.roleKey === AGENT_DEFAULT_ROLE_KEY || isDefaultRow(r));
  return { revoke: rows.filter((r) => r !== kept && !endedByCreate(r)).map((r) => r.assignment_id), create: created };
}

export interface AgentRole {
  agentName: string;
  identity: AgentIdentity;
  value: RoleValue;
  /** Set to a date: the role ends then. */
  expiresAt: string | null;
}

/**
 * Every agent identity of one project with its role, and the write. `hidden`
 * when the viewer may not read IAM (the reads answer 403): the role exists,
 * it is not theirs to see.
 */
export function useAgentRoles(accountId: string | undefined, projectId: string) {
  const queryClient = useQueryClient();
  const identities = useAgentIdentities(accountId);
  const assignments = useProjectAgentAssignments(accountId, projectId);
  const catalog = useAccountRoles(accountId ?? '', Boolean(accountId));
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  const roles = useMemo<AgentRole[]>(
    () =>
      (identities.data ?? [])
        .filter((i) => i.project_id === projectId && i.agent_name)
        .map((identity) => {
          const rows = ceilingAssignments(assignments.data, identity.service_account_id, projectId);
          return {
            agentName: identity.agent_name as string,
            identity,
            value: agentRoleValue(rows, { pathAccess }),
            expiresAt: rows[0]?.expires_at ?? null,
          };
        })
        .sort((a, b) => a.agentName.localeCompare(b.agentName)),
    [identities.data, assignments.data, projectId, pathAccess],
  );

  const setRole = useMutation({
    mutationFn: async ({ agentName, next }: { agentName: string; next: RoleValue }) => {
      const identity = roles.find((r) => r.agentName === agentName)?.identity;
      if (!accountId || !identity) throw new Error(`No identity for agent ${agentName}`);
      // Every role row of the agent, an account row too: its service account belongs to this workspace only.
      const rows = ceilingAssignments(assignments.data, identity.service_account_id, projectId);
      const writes = agentRoleWrites(rows, next, identity.service_account_id, projectId, catalog.data);
      // Create first: an agent with a role never holds none in between (agentRoleWrites).
      if (writes.create) await createAssignment(accountId, writes.create);
      for (const id of writes.revoke) await revokeAssignment(accountId, id);
    },
    onSettled: () => {
      void invalidatePermissionProbes(queryClient, { accountId });
      void queryClient.invalidateQueries({ queryKey: projectAgentAssignmentsQueryKey(accountId, projectId) });
      void queryClient.invalidateQueries({ queryKey: agentIdentitiesQueryKey(accountId) });
      void queryClient.invalidateQueries({ queryKey: ['iam-assignments', accountId] });
    },
  });

  return {
    roles,
    /** The account's role catalog: what an agent may hold (`agentRoleOptions`) and each role's name. */
    catalog: catalog.data,
    /** The catalog read ended, with roles or an error: a role it cannot name is never waited for. */
    catalogSettled: catalog.isSuccess || catalog.isError,
    isLoading: identities.isLoading || assignments.isLoading,
    hidden: identities.isError || assignments.isError,
    setRole,
  };
}
