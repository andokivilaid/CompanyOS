/**
 * With `path_access` on, a connector view never says what an agent is given
 * to a caller who may not read that agent's file: its grants, its accounts
 * and its rule sets are that file's lines. Flag off: nothing is left out.
 */
import type { Context } from 'hono';
import { actorOf } from '../iam/actor';
import { agentOfOwnSet } from './agent-own-rules';
import { agentConfigNotShared, agentSeenBy, loadProjectRow, unreadAgentConfigs } from '../projects/surface';

/** Whether the caller may not read agent `name`'s file. */
export type UnreadAgent = (name: string) => boolean;

export async function unreadAgentsOf(c: Context, projectId: string, admin: { accountId: string }): Promise<UnreadAgent> {
  return (await unreadAgentConfigs(await actorOf(c, admin.accountId), projectId)) ?? (() => false);
}

/** `view` without the rows of the agents `unread` names. */
export const readableRows = <V extends { agents: ReadonlyArray<{ agent: string }> }>(view: V, unread: UnreadAgent): V => ({
  ...view,
  agents: view.agents.filter((row) => !unread(row.agent)),
});

/** Whether set `name` is the own set of an agent `unread` names (`@<agent>`): its name, description and rules are lines of that agent's file. */
export function unreadOwnSet(name: string, unread: UnreadAgent): boolean {
  const agent = agentOfOwnSet(name);
  return agent !== null && unread(agent);
}

/** The body of a 409 `policy_set_in_use` for set `name`, its users the caller may not read counted, not named. */
export function policySetInUseBody(body: Record<string, unknown>, name: string, unread: UnreadAgent): Record<string, unknown> {
  const users = body.code === 'policy_set_in_use' && Array.isArray(body.agents) ? (body.agents as string[]) : [];
  const shown = users.filter((agent) => !unread(agent));
  const hidden = users.length - shown.length;
  if (hidden === 0) return body;
  const others = `${hidden} agent${hidden === 1 ? '' : 's'} nobody shared with you`;
  const named = shown.map((agent) => `"${agent}"`).join(', ');
  return { ...body, agents: shown, error: `policy set "${name}" is used by ${named ? `${named} and ${others}` : others}. Give those agents another set first.` };
}

/**
 * The refusal of a form that edits declared agent `agent` for a caller its
 * file is not shared with, or null. Asked before the form compares the edit
 * with the file: an edit that changes nothing answers with the agent's lines.
 */
export async function unreadAgentRefusal(
  c: Context,
  projectId: string,
  admin: { accountId: string },
  agent: string,
): Promise<{ status: 403 | 404; body: { error: string; code: string } } | null> {
  const row = await loadProjectRow(projectId);
  const seen = row ? await agentSeenBy({ actor: await actorOf(c, admin.accountId), projectId, row }, agent) : 'read';
  if (seen === 'read') return null;
  if (seen === 'hidden') return { status: 404, body: { error: `No agent "${agent}" in kortix.yaml.`, code: 'agent_not_found' } };
  return { status: 403, body: agentConfigNotShared(agent) };
}
