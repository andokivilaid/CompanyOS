/**
 * Who may run a Bot (v1, flag `kortix_v2_ux`): the IAM object grants on the
 * agent (`object_type = 'agent'`, `object_id = <slug>`), the rows the agent
 * access dialog writes. An agent with no grant row is closed to a member
 * (the `agent` type's unscoped default), so every Bot carries one:
 *
 * - Personal (`visibility: 'private'`): one `agent-user` grant to its owner.
 * - Team (`visibility: 'workspace'`): one `agent-user` grant to the workspace
 *   principal (`principal_type = 'project'`), which every member of the
 *   workspace holds.
 *
 * Project managers (`project.write`) run every agent whatever the grants say;
 * that is the agent rule, not a Bot rule.
 */
import { SYSTEM_ACTOR, assignRole } from '../../../iam/assignments';
import { loadObjectGrants } from '../../../iam/authorize';
import { invalidateIamCacheForProjectResources } from '../../../iam/cache-invalidation';
import { deleteResourceGrant, listResourceGrants, upsertResourceGrant } from '../../../iam/resource-grants';

export type BotVisibility = 'private' | 'workspace';

export interface ObjectGrantPrincipal {
  principalType: string;
  principalId: string;
}

/** `workspace` when the whole workspace holds a grant on the agent, else `private`. Pure. */
export function botVisibilityOf(principals: readonly ObjectGrantPrincipal[] | undefined): BotVisibility {
  return principals?.some((grant) => grant.principalType === 'project') ? 'workspace' : 'private';
}

/** The agent grants of the workspace, by agent slug. One read (memoized per project). */
export async function loadAgentGrants(projectId: string): Promise<Map<string, ObjectGrantPrincipal[]>> {
  return (await loadObjectGrants(projectId, 'agent')) as Map<string, ObjectGrantPrincipal[]>;
}

/** Grant agent `slug` to one person (idempotent). */
export async function grantBotToPerson(input: { accountId: string; projectId: string; slug: string; userId: string; grantedBy: string }): Promise<void> {
  await upsertResourceGrant({
    accountId: input.accountId,
    projectId: input.projectId,
    resourceType: 'agent',
    resourceId: input.slug,
    principalType: 'member',
    principalId: input.userId,
    grantedBy: input.grantedBy,
  });
}

/** Grant agent `slug` to the whole workspace (idempotent). */
export async function grantBotToWorkspace(input: { accountId: string; projectId: string; slug: string; grantedBy: string }): Promise<void> {
  await assignRole(SYSTEM_ACTOR, input.accountId, {
    principal: { type: 'project', id: input.projectId },
    roleKey: 'agent-user',
    scope: { type: 'project', id: input.projectId },
    object: { type: 'agent', id: input.slug },
    expiresAt: null,
    source: 'manual',
    grantedBy: input.grantedBy,
  });
  invalidateIamCacheForProjectResources(input.projectId);
}

/**
 * Make agent `slug` Personal or Team. Team adds the workspace grant. Personal
 * removes it and keeps (or adds) the grant of `ownerUserId`, so the Bot never
 * closes to its own owner. Person and group grants other than these stay.
 */
export async function setBotVisibility(input: {
  accountId: string;
  projectId: string;
  slug: string;
  visibility: BotVisibility;
  ownerUserId: string;
  grantedBy: string;
}): Promise<void> {
  if (input.visibility === 'workspace') {
    await grantBotToWorkspace(input);
    return;
  }
  await grantBotToPerson({ ...input, userId: input.ownerUserId });
  const grants = await listResourceGrants(input.projectId);
  const workspaceGrants = grants.filter(
    (grant) => grant.resourceType === 'agent' && grant.resourceId === input.slug && (grant.principalType as string) === 'project',
  );
  for (const grant of workspaceGrants) await deleteResourceGrant(grant.grantId, input.projectId, input.accountId);
  invalidateIamCacheForProjectResources(input.projectId);
}
