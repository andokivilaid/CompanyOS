/**
 * Per-agent capabilities (Bots v1): the database reads behind
 * ./agent-capabilities.ts. A stored list is enforced with `kortix_v2_ux` on or
 * off. When no capability's workspace flag is on, nothing can be withheld, so
 * each function reads only the project row (or nothing, when the caller
 * passes the metadata) and no agent_profiles query runs.
 */
import { projectSessions, schema } from '@kortix/db';
import { BOT_CAPABILITIES, type BotCapability } from '@kortix/api-contract';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { AGENT_CAPABILITY_FLAGS, anyCapabilityFlagOn, storedCapabilityList, withheldAgentCapabilities } from './agent-capabilities';

/**
 * How many spawn steps the session limit walks up to the root Bot. kortixd's
 * nesting depth is configurable (`KORTIX_PI_CLOUD_SUBAGENTS_MAX_DEPTH`, default
 * 2), so this is a safety bound, not the runtime's limit: a chain still going
 * past it withholds every capability (`chainCapabilityLists`).
 */
export const CAPABILITY_CHAIN_MAX_DEPTH = 64;

/** `agent_profiles.capabilities` of one agent: null when it has no row or no list. */
export async function agentProfileCapabilities(projectId: string, agentName: string): Promise<string[] | null> {
  const [row] = await db
    .select({ capabilities: schema.agentProfiles.capabilities })
    .from(schema.agentProfiles)
    .where(and(eq(schema.agentProfiles.projectId, projectId), eq(schema.agentProfiles.agentName, agentName)))
    .limit(1);
  return storedCapabilityList(row?.capabilities ?? null);
}

/**
 * The agent's per-agent list: null when the agent has none, or when no
 * capability's workspace flag is on (no query). `metadata` is the project
 * row's, read already by the caller.
 */
export async function agentCapabilityLimit(projectId: string, metadata: unknown, agentName: string | null | undefined): Promise<string[] | null> {
  if (!agentName || !anyCapabilityFlagOn(metadata)) return null;
  return agentProfileCapabilities(projectId, agentName);
}

async function projectMetadata(projectId: string): Promise<{ metadata: unknown } | null> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  return row ?? null;
}

/**
 * The stored capability lists along the session's spawn chain: the session,
 * then its server-written spawn ancestors (`metadata.spawned_by_session` equal
 * to `parent_session_id`, the rule needs-you/attribution.ts follows). One
 * recursive read. A node whose agent has no list contributes nothing.
 * `truncated`: the chain goes on past {@link CAPABILITY_CHAIN_MAX_DEPTH}, so
 * its root is unknown.
 */
async function chainCapabilityLists(projectId: string, sessionId: string): Promise<{ lists: Array<string[] | null>; truncated: boolean }> {
  const rows = await db.execute<{ capabilities: unknown; truncated: boolean }>(sql`
    with recursive chain as (
      select s.session_id, s.agent_name, s.parent_session_id, s.metadata, 0 as depth
        from ${projectSessions} s
       where s.project_id = ${projectId} and s.session_id = ${sessionId}
      union all
      select p.session_id, p.agent_name, p.parent_session_id, p.metadata, chain.depth + 1
        from chain
        join ${projectSessions} p on p.session_id = chain.parent_session_id and p.project_id = ${projectId}
       where chain.depth < ${CAPABILITY_CHAIN_MAX_DEPTH}
         and chain.metadata ->> 'spawned_by_session' = chain.parent_session_id
    )
    select ap.capabilities, false as truncated
      from chain
      join ${schema.agentProfiles} ap on ap.project_id = ${projectId} and ap.agent_name = chain.agent_name
    union all
    select null, true
      from chain
     where chain.depth = ${CAPABILITY_CHAIN_MAX_DEPTH}
       and chain.metadata ->> 'spawned_by_session' = chain.parent_session_id
  `);
  const all = [...rows];
  return {
    lists: all.filter((row) => !row.truncated).map((row) => storedCapabilityList(row.capabilities ?? null)),
    truncated: all.some((row) => row.truncated === true),
  };
}

/**
 * The capabilities a session's agent may not use although their workspace flag
 * is on: the union over the session and its spawn ancestors, so a child never
 * escapes the limit of the Bot that started it. A chain deeper than
 * {@link CAPABILITY_CHAIN_MAX_DEPTH} withholds every capability. Empty for an unknown session,
 * when no capability flag is on, or when no agent in the chain has a list.
 * `metadata`: the project row's when the caller loaded it (saves one read).
 */
export async function sessionWithheldCapabilities(projectId: string, sessionId: string, metadata?: unknown): Promise<BotCapability[]> {
  const project = metadata === undefined ? await projectMetadata(projectId) : { metadata };
  if (!project || !anyCapabilityFlagOn(project.metadata)) return [];
  const chain = await chainCapabilityLists(projectId, sessionId);
  // The root Bot is out of reach: its limit is unknown, so every capability is withheld (fail closed).
  if (chain.truncated) return BOT_CAPABILITIES.filter((capability) => resolveFeatureFlag(project.metadata, AGENT_CAPABILITY_FLAGS[capability]));
  const withheld = new Set<BotCapability>();
  for (const list of chain.lists) {
    for (const capability of withheldAgentCapabilities(project.metadata, list)) withheld.add(capability);
  }
  return BOT_CAPABILITIES.filter((capability) => withheld.has(capability));
}

/** The session's agent may use `capability` (its workspace flag is checked by the caller). */
export async function sessionMayUseCapability(projectId: string, sessionId: string | null, capability: BotCapability): Promise<boolean> {
  if (!sessionId) return true;
  return !(await sessionWithheldCapabilities(projectId, sessionId)).includes(capability);
}
