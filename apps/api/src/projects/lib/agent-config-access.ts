/**
 * What the agent page reads about the caller (Drive-style Access Plan A7.2,
 * A7.7), with `path_access` on and the config volume serving the workspace:
 * their level on the agent's file `/Config/agents/<name>.yaml`, the keys a save at
 * `write` applies, and their own open suggestion that holds the file.
 *
 * Flag off, or the volume does not serve the workspace: nothing is read and
 * the agent config answer is today's.
 */

import { isMyKortixAgentName } from '@kortix/shared';
import { authorize } from '../../iam';
import type { Actor } from '../../iam/actor';
import { AGENT_CONTENT_KEYS, AGENT_FILE_MANAGE_ACTION, AGENT_WRITE_KEYS, generalAccessOn, personAgentFileLevel } from '../../iam/path-access';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { actsAsPerson } from '../held-changes';
import type { ConfigWriterRef } from './config-save';
import { suggestsByLevel } from './config-write-gate';
import { hiddenResourcesForRequest, writtenScope, type ResourceAccessContext } from './project-resources';
import type { HeldRead } from '../trigger-types';

/**
 * The caller's level on an agent's file and the keys their save applies
 * (`GET …/agents/:name/config` `access`). At `read` none: every change is a
 * suggestion (AD2: read makes a change request).
 */
export interface AgentConfigAccess {
  level: 'read' | 'write' | 'manage';
  saves: string[];
}

/** The agent's keys a save at `write` applies: its content and its skills list. Any other key is a permission line (manage). */
export const AGENT_SAVES_AT_WRITE: readonly string[] = [...AGENT_CONTENT_KEYS, ...AGENT_WRITE_KEYS].sort();

/** True when the agent page reads the caller's level and suggestion: `path_access` on, the volume serving, a person. */
export function agentPageReadsLevel(project: { metadata: unknown }, store: string, actor: Actor): boolean {
  return store === 'volume' && resolveFeatureFlag(project.metadata, 'path_access') && actsAsPerson(actor);
}

/**
 * The answer of a read by name of an agent the caller may run and whose file
 * is not shared with them (`ReadScope.agentConfig`, A8.3). They see the agent
 * in their lists, so this names the reason where a hidden agent answers 404.
 */
export function agentConfigNotShared(agentName: string): { error: string; code: 'agent_config_not_shared' } {
  return {
    error: `You can use the agent "${agentName}", but its configuration is not shared with you. A workspace admin shares it in Files: /Config/agents/${agentName}.yaml.`,
    code: 'agent_config_not_shared',
  };
}

/**
 * The person's level on `/Config/agents/<agentName>.yaml`, as their save takes it.
 * With stored general access (A2.12) their general rows and grants decide,
 * whatever their role may write. Before it, the role rule: manage with
 * `project.agent.write`, else their grants (`personAgentFileLevel`). Null for
 * a person who does not see the file: the route then answers as before.
 */
export async function agentConfigAccessFor(
  actor: Actor,
  project: { projectId: string; metadata: unknown },
  agentName: string,
): Promise<AgentConfigAccess | null> {
  const general = generalAccessOn(project.metadata);
  const byRole = !general && (await authorize(actor, AGENT_FILE_MANAGE_ACTION, { type: 'project', id: project.projectId })).allowed;
  const level = byRole ? 'manage' : await personAgentFileLevel(actor, project.projectId, agentName, { general });
  if (level === 'none') return null;
  return { level, saves: level === 'read' ? [] : [...AGENT_SAVES_AT_WRITE] };
}

/**
 * What the caller sees of the declared agent `agentName`, for a form that
 * edits it: `hidden` (the form answers as for an agent that does not exist),
 * `not_shared` (they may run it, and its configuration is closed to them), or
 * `read`. A person with a level on its file reads it here even when IAM closes
 * the agent to them: the save decides. Flag off: `read`, with no query.
 */
export async function agentSeenBy(ctx: ResourceAccessContext, agentName: string): Promise<'hidden' | 'not_shared' | 'read'> {
  if (isMyKortixAgentName(agentName) || !resolveFeatureFlag(ctx.row.metadata, 'path_access')) return 'read';
  const scope = await hiddenResourcesForRequest(ctx);
  if (!scope?.agentConfig(agentName)) return 'read';
  if (actsAsPerson(ctx.actor) && (await agentConfigAccessFor(ctx.actor, ctx.row, agentName))) return 'read';
  return scope.agent(agentName) ? 'hidden' : 'not_shared';
}

/**
 * Whether agent `agentName`, which `manifest` declares, is one whose
 * configuration the caller may not read ({@link agentSeenBy}). A form that
 * edits an agent asks this before it compares the edit with the file: an edit
 * that changes nothing answers with the agent's own lines. A name `manifest`
 * does not declare is a new agent, and the save decides.
 */
export async function agentConfigUnread(ctx: ResourceAccessContext, agentName: string, manifest: { raw: Record<string, unknown> }): Promise<boolean> {
  const declared = writtenScope(manifest.raw)?.agents;
  if (declared && !declared.some((agent) => agent.name === agentName)) return false;
  return (await agentSeenBy(ctx, agentName)) !== 'read';
}

/**
 * AD2 (read makes a change request): with `path_access` on, a person or an
 * agent session who does not hold `project.agent.write` reaches an agent's
 * save at read on its file (`hiddenResourcesForWrite` `suggestsAtRead`), and
 * the save holds the change for a person with manage. A holder of the action
 * keeps the rule that a read grant opens no write: their save is not held.
 * Flag off: false, with no query.
 */
export async function agentWriteSuggestsAtRead(actor: Actor, project: { projectId: string; metadata: unknown }): Promise<boolean> {
  if (!resolveFeatureFlag(project.metadata, 'path_access') || !suggestsByLevel(actor)) return false;
  return !(await authorize(actor, AGENT_FILE_MANAGE_ACTION, { type: 'project', id: project.projectId })).allowed;
}

/**
 * The writer whose held copy the agent page reads: the person only. A
 * session's held copy stays out of the read (its edits read it through the
 * write routes, P4.4), and Kortix itself holds none.
 */
export function personHeldReader(writer: ConfigWriterRef): ConfigWriterRef {
  return async () => {
    const who = await writer();
    return who && !who.system && !who.sessionPrincipal ? who : null;
  };
}

/** The caller's open suggestion as the agent config answer names it, when the read laid it over the head and it holds `agentFile`. */
export function agentSuggestionOf(held: HeldRead | undefined, agentFile: string): { cr_id: string; number: number; revision?: number } | null {
  if (!held || held.number === undefined || !(agentFile in held.files)) return null;
  return { cr_id: held.crId, number: held.number, ...(held.revision !== undefined ? { revision: held.revision } : {}) };
}
