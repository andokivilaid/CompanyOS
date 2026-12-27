/**
 * Needs you attribution: which agent asked, and which Bot the item belongs to.
 *
 * `agent_name` is the agent of the session that asked (`project_sessions.agent_name`),
 * with the `default` sentinel resolved to the project default agent and the
 * legacy My Kortix slug `meta` read as `mykortix`.
 *
 * `bot_id` is the nearest session in the chain that belongs to a Bot: the
 * session itself first, then its ancestors over the server-written spawn edge
 * only (`metadata.spawned_by_session` equal to `parent_session_id`: the
 * parent is client-settable, the spawn edge is not; the rule
 * drives/agent-folder.ts follows), at most `ATTRIBUTION_MAX_DEPTH` steps up. A
 * session belongs to a Bot when it is a v1 Bot chat session or a run of one
 * (`agent_chat_runs` -> `agent_chats.agent_name`), or when its own agent is a
 * primary agent of the project config. That Bot counts only when the caller
 * may use it (`usable`); else `bot_id` is null, so an item never names a
 * Bot the caller cannot see.
 *
 * One recursive read covers every session of a response (`loadSessionChains`).
 * `attributeChains` is pure.
 */
import { projectSessions, schema } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME, canonicalAgentName } from '@kortix/shared';
import { sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import type { LoadedAgents } from '../../agents/types';

// The v1 Bot chat tables, read through the schema namespace (the package root does not name them).
const { agentChatRuns, agentChats } = schema;

/** How many `parent_session_id` steps the Bot lookup walks up from the asking session. */
export const ATTRIBUTION_MAX_DEPTH = 10;

/** The project's agents as attribution reads them. */
export interface AgentRoster {
  /** The agent the `default` sentinel names; null when the project names none. */
  defaultAgent: string | null;
  /** Canonical slugs of the primary agents (the Bots), My Kortix included when it runs. */
  primary: ReadonlySet<string>;
}

/** One session of one chain: the asking session (`depth` 0) or one of its ancestors. */
export interface ChainNode {
  /** The asking session the chain starts at. */
  startId: string;
  sessionId: string;
  agentName: string | null;
  depth: number;
  /** The agent of the v1 Bot chat this session belongs to (a chat session or a chat run); null for none. */
  chatAgent: string | null;
  /** The session is the current DM session, or a thread worker, of the caller's own chat with `chatAgent`. */
  ownCurrentChat?: boolean;
}

export interface Attribution {
  agentName: string | null;
  botId: string | null;
  /** Set when the session is in the Bot's chat tree (its DM or a run of it). */
  chatBot?: string;
  /**
   * The caller's current DM session or thread worker with `chatBot`, when the chain reaches it.
   * An ask that session answers links to the Bot; an ask of an earlier
   * generation, a task or another person's chat keeps its own link.
   */
  chatSession?: string;
}

export const NO_ATTRIBUTION: Attribution = Object.freeze({ agentName: null, botId: null });

/** The roster from the loaded agents. `metadataDefault` is `projects.metadata.default_agent`, read when the manifest names none. */
export function rosterOf(loaded: Pick<LoadedAgents, 'specs' | 'defaultAgent' | 'builtinAgents'> | null, metadataDefault: unknown): AgentRoster {
  const primary = new Set<string>();
  for (const spec of loaded?.specs ?? []) {
    if (spec.primary && spec.enabled !== false) primary.add(canonicalAgentName(spec.name));
  }
  if (loaded?.builtinAgents?.my_kortix === true) primary.add(MY_KORTIX_AGENT_NAME);
  const fallback = typeof metadataDefault === 'string' && metadataDefault.trim() ? metadataDefault.trim() : null;
  const named = loaded?.defaultAgent ?? fallback;
  return { defaultAgent: named ? canonicalAgentName(named) : null, primary };
}

/** A session's `agent_name` as a real agent slug: `default` resolved, `meta` canonical. Null when unknown. */
export function resolveAgentName(raw: string | null | undefined, roster: Pick<AgentRoster, 'defaultAgent'>): string | null {
  const name = raw?.trim();
  if (!name) return null;
  if (name === 'default') return roster.defaultAgent;
  return canonicalAgentName(name);
}

/**
 * Attribution per asking session id. A session with no chain row (gone, another project) is absent.
 * `usable`: the Bots the caller may use; the nearest Bot outside it attributes to none. Pure.
 */
export function attributeChains(nodes: readonly ChainNode[], roster: AgentRoster, usable: ReadonlySet<string>): Map<string, Attribution> {
  const chains = new Map<string, ChainNode[]>();
  for (const node of nodes) {
    const chain = chains.get(node.startId);
    if (chain) chain.push(node);
    else chains.set(node.startId, [node]);
  }
  const out = new Map<string, Attribution>();
  for (const [startId, chain] of chains) {
    chain.sort((a, b) => a.depth - b.depth);
    const self = chain.find((node) => node.depth === 0);
    const agentName = self ? resolveAgentName(self.agentName, roster) : null;
    let botId: string | null = null;
    let inChat = false;
    let chatSession: string | undefined;
    for (const node of chain) {
      if (node.depth > ATTRIBUTION_MAX_DEPTH) break;
      if (node.chatAgent) {
        botId = canonicalAgentName(node.chatAgent);
        inChat = true;
        chatSession = chain.find((n) => n.depth <= ATTRIBUTION_MAX_DEPTH && n.ownCurrentChat && n.chatAgent && canonicalAgentName(n.chatAgent) === botId)?.sessionId;
        break;
      }
      const agent = resolveAgentName(node.agentName, roster);
      if (agent && roster.primary.has(agent)) {
        botId = agent;
        break;
      }
    }
    const usableBot = botId && usable.has(botId) ? botId : null;
    out.set(startId, { agentName, botId: usableBot, ...(usableBot && inChat ? { chatBot: usableBot, ...(chatSession ? { chatSession } : {}) } : {}) });
  }
  return out;
}

/**
 * The chain of every session in `sessionIds`: the session, then its
 * server-written spawn ancestors (`metadata.spawned_by_session`) up to
 * `ATTRIBUTION_MAX_DEPTH` steps, each with the Bot chat it belongs to, and
 * whether it is the current DM session or a thread worker of `userId`'s own chat.
 * One recursive query for the whole batch; a cycle stops at the depth bound.
 */
export async function loadSessionChains(projectId: string, sessionIds: readonly string[], userId: string | null = null): Promise<ChainNode[]> {
  const ids = [...new Set(sessionIds.filter(Boolean))];
  if (ids.length === 0) return [];
  const rows = await db.execute<{ start_id: string; session_id: string; agent_name: string | null; depth: number; chat_agent: string | null; own_current: boolean | null }>(sql`
    with recursive chain as (
      select s.session_id as start_id, s.session_id, s.agent_name, s.parent_session_id, s.metadata, 0 as depth
        from ${projectSessions} s
       where s.project_id = ${projectId}
         and s.session_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
      union all
      select chain.start_id, p.session_id, p.agent_name, p.parent_session_id, p.metadata, chain.depth + 1
        from chain
        join ${projectSessions} p on p.session_id = chain.parent_session_id and p.project_id = ${projectId}
       where chain.depth < ${ATTRIBUTION_MAX_DEPTH}
         and chain.metadata ->> 'spawned_by_session' = chain.parent_session_id
    )
    select chain.start_id, chain.session_id, chain.agent_name, chain.depth::int as depth,
           coalesce(run_chat.agent_name, current_chat.agent_name) as chat_agent,
           ((current_chat.user_id is not null and current_chat.user_id::text = ${userId ?? ''})
             or (r.trigger = 'thread' and run_chat.user_id is not null and run_chat.user_id::text = ${userId ?? ''})) as own_current
      from chain
      left join ${agentChatRuns} r on r.session_id = chain.session_id
      left join ${agentChats} run_chat on run_chat.chat_id = r.chat_id and run_chat.project_id = ${projectId}
      left join ${agentChats} current_chat on current_chat.current_session_id = chain.session_id and current_chat.project_id = ${projectId}
  `);
  return [...rows].map((row) => ({
    startId: row.start_id,
    sessionId: row.session_id,
    agentName: row.agent_name,
    depth: Number(row.depth),
    chatAgent: row.chat_agent,
    ownCurrentChat: row.own_current === true,
  }));
}
