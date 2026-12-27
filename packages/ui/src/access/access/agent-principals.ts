'use client';

// Agents as principals.
//
// An agent session authorizes as the AGENT (its service account), not as the
// person who launched it. Its role (a role assignment on the service account,
// or the default for agents) is the most it can reach; its rules on each
// connector decide what runs, asks or is blocked; people-only actions always
// ask. This module reads the identities and role assignments; `agent-role.ts`
// reads and writes the role. Enforcement is server-side
// (`apps/api/src/iam/authorize.ts`); nothing here decides access.

import {
  listAgentIdentities,
  listProjectAgentIdentities,
  listAssignments,
  type AgentIdentity,
  type RoleAssignment,
} from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';

/** The service account an agent runs as in one project, or null. */
export function agentIdentityFor(
  identities: readonly AgentIdentity[] | undefined,
  projectId: string,
  agentName: string,
): AgentIdentity | null {
  return (
    identities?.find((i) => i.project_id === projectId && i.agent_name === agentName) ?? null
  );
}

/**
 * The ceiling-bearing assignments of one agent in one project: role rows (not
 * object grants) bound to its service account at the project, or at the
 * account (which covers every project).
 */
export function ceilingAssignments(
  assignments: readonly RoleAssignment[] | undefined,
  serviceAccountId: string,
  projectId: string,
): RoleAssignment[] {
  return (assignments ?? []).filter(
    (a) =>
      a.principal_type === 'service_account' &&
      a.principal_id === serviceAccountId &&
      !a.object_type &&
      (a.scope_type === 'account' || a.scope_id === projectId),
  );
}

export const agentIdentitiesQueryKey = (accountId: string | undefined) =>
  ['iam-agent-identities', accountId] as const;

export const projectAgentIdentitiesQueryKey = (projectId: string | undefined) =>
  ['project-agent-identities', projectId] as const;

/**
 * The account's agent identities. Admin-only: the route asserts `policy.read`,
 * and a 403 is an answer ("you cannot see the ceiling"), not an error to toast.
 */
/** One project's agent identities — readable by any project member. */
export function useProjectAgentIdentities(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: projectAgentIdentitiesQueryKey(projectId),
    queryFn: () => listProjectAgentIdentities(projectId as string),
    enabled: enabled && !!projectId,
    staleTime: 60_000,
    retry: false,
  });
}

export function useAgentIdentities(accountId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: agentIdentitiesQueryKey(accountId),
    queryFn: () => listAgentIdentities(accountId as string),
    enabled: enabled && !!accountId,
    staleTime: 60_000,
    retry: false,
  });
}

/** Query key for one account's IAM roles list — shared by every reader
 *  (`useAgentAuthority` below, `ProjectAgentAccessList`) and by the early
 *  prefetch in `access-projects-tab.tsx`, so all three land in one cache
 *  entry instead of the literal `['iam-roles', accountId]` drifting between
 *  hand-copied call sites. */
export const agentRolesQueryKey = (accountId: string | undefined) =>
  ['iam-roles', accountId] as const;

/** Query key for one project's service-account role assignments — shared with
 *  {@link fetchProjectAgentAssignments} so an early prefetch (e.g.
 *  `access-projects-tab.tsx`, which knows `accountId`/`projectId` long before
 *  `ProjectAgentAccessList` mounts) lands in the exact cache slot this hook
 *  reads, instead of a second request under a slightly different key. */
export const projectAgentAssignmentsQueryKey = (
  accountId: string | undefined,
  projectId: string,
) => ['iam-assignments', accountId, 'service_account', projectId] as const;

/** The two-request merge behind {@link useProjectAgentAssignments}, factored
 *  out so a prefetch can call the SAME fetch — not a hand-copied duplicate
 *  that silently drifts from the filter below. */
export async function fetchProjectAgentAssignments(
  accountId: string,
  projectId: string,
): Promise<RoleAssignment[]> {
  const [project, account] = await Promise.all([
    listAssignments(accountId, { scopeType: 'project', scopeId: projectId }),
    listAssignments(accountId, { scopeType: 'account' }),
  ]);
  return [...project, ...account].filter(
    (a) => a.principal_type === 'service_account' && !a.object_type,
  );
}

/** Every service-account role assignment in one project. Admin-only. */
export function useProjectAgentAssignments(
  accountId: string | undefined,
  projectId: string,
  enabled = true,
) {
  return useQuery({
    queryKey: projectAgentAssignmentsQueryKey(accountId, projectId),
    queryFn: () => fetchProjectAgentAssignments(accountId as string, projectId),
    enabled: enabled && !!accountId,
    staleTime: 30_000,
    retry: false,
  });
}
