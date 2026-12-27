/**
 * A person's own arrangement of the Agents list (`GET` and `PUT
 * /workspaces/:id/bot-layout`): their sections and pins, one row per
 * (workspace, person) in `kortix.agent_list_layouts`. Every read and write
 * names the caller, so nobody sees another person's. The last write wins. The
 * row goes with the workspace (foreign key), with the membership
 * (`deleteMemberAgentListLayouts`, offboarding) and with the login
 * (`deleteUserAgentListLayouts`, account erasure).
 */
import type { BotLayout, BotLayoutResponse } from '@kortix/api-contract';
import { agentListLayouts } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { projectsView } from '../../../workspaces/rows';

export async function getAgentListLayout(projectId: string, userId: string): Promise<BotLayoutResponse> {
  const [row] = await db
    .select({ layout: agentListLayouts.layout, updatedAt: agentListLayouts.updatedAt })
    .from(agentListLayouts)
    .where(and(eq(agentListLayouts.projectId, projectId), eq(agentListLayouts.userId, userId)))
    .limit(1);
  return { layout: row?.layout ?? null, updated_at: row?.updatedAt.toISOString() ?? null };
}

export async function setAgentListLayout(projectId: string, userId: string, layout: BotLayout): Promise<BotLayoutResponse> {
  const updatedAt = new Date();
  await db
    .insert(agentListLayouts)
    .values({ projectId, userId, layout, updatedAt })
    .onConflictDoUpdate({ target: [agentListLayouts.projectId, agentListLayouts.userId], set: { layout, updatedAt } });
  return { layout, updated_at: updatedAt.toISOString() };
}

/** A member left or was removed: their arrangement in the account's workspaces goes. */
export async function deleteMemberAgentListLayouts(accountId: string, userId: string): Promise<void> {
  const accountProjects = db.select({ id: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, accountId));
  await db.delete(agentListLayouts).where(and(eq(agentListLayouts.userId, userId), inArray(agentListLayouts.projectId, accountProjects)));
}

/** Account erasure: the person's arrangements, in every workspace. */
export async function deleteUserAgentListLayouts(userId: string): Promise<void> {
  await db.delete(agentListLayouts).where(eq(agentListLayouts.userId, userId));
}
