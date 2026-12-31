/**
 * Who raised a review item: the agent and the title of its origin session, on
 * every kind (native items, change requests, connector calls). The adapters
 * know no session, so the routes label the items they return.
 */
import { projectSessions } from '@kortix/db';
import { LEGACY_MY_KORTIX_AGENT_NAME, MY_KORTIX_AGENT_NAME, canonicalAgentName } from '@kortix/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { resolveAgentName } from './lib/needs-you/attribution';
import { rosterFor } from './lib/needs-you/roster';
import type { ProjectReadView } from './lib/project-read-view';
import type { ProjectRow } from './lib/serializers';
import { readAskSessions } from './lib/session-ask-sessions';

/** The `agent_name` values stored for one agent: its slug, My Kortix's old slug, and `default` when it is the default agent. */
export function storedAgentNames(agent: string, defaultAgent: string | null): string[] {
  const name = canonicalAgentName(agent);
  return [name, ...(name === MY_KORTIX_AGENT_NAME ? [LEGACY_MY_KORTIX_AGENT_NAME] : []), ...(name === defaultAgent ? ['default'] : [])];
}

export async function agentFilterNames(project: ProjectRow, agent: string): Promise<string[]> {
  return storedAgentNames(agent, (await rosterFor(project)).defaultAgent);
}

/** Rows whose origin session runs one of `agents`. */
export function raisedBySessionOf(sessionColumn: PgColumn, agents: readonly string[]): SQL {
  return sql`exists (
    select 1 from ${projectSessions} as raised_by
    where raised_by.session_id = ${qualifiedColumn(sessionColumn)}
      and raised_by.agent_name in (${sql.join(agents.map((name) => sql`${name}`), sql`, `)})
  )`;
}

/** The titles of these sessions, by id. A session the caller may not open is left out, as the session list hides it. */
export async function openableSessionTitles(
  projectId: string,
  view: () => Promise<Pick<ProjectReadView, 'openableSessionIds'>>,
  sessionIds: readonly (string | null)[],
): Promise<Map<string, string | null>> {
  const ids = [...new Set(sessionIds.flatMap((id) => id ?? []))];
  if (!ids.length) return new Map();
  const [sessions, openable] = await Promise.all([readAskSessions(projectId, ids), view().then((v) => v.openableSessionIds(ids))]);
  return new Map([...sessions.values()].filter((s) => openable.has(s.sessionId)).map((s) => [s.sessionId, s.title]));
}

type Labelled = { origin_session_id: string | null; agent: string; origin_session_title?: string | null };

/** Set `agent` and `origin_session_title` in place. The title is null for a session the caller may not open, as the session list hides it. */
export async function labelReviewItems(project: ProjectRow, view: Pick<ProjectReadView, 'openableSessionIds'>, items: Labelled[]): Promise<void> {
  const ids = items.flatMap((item) => item.origin_session_id ?? []);
  const [sessions, openable] = await Promise.all([
    readAskSessions(project.projectId, ids),
    ids.length ? view.openableSessionIds(ids) : new Set<string>(),
  ]);
  const stored = items.map((item) => (item.origin_session_id ? sessions.get(item.origin_session_id)?.agentName : null) ?? item.agent);
  // The agent config is read only when a session names no agent of its own.
  const defaultAgent = stored.includes('default') ? (await rosterFor(project)).defaultAgent : null;
  for (const [index, item] of items.entries()) {
    item.agent = resolveAgentName(stored[index], { defaultAgent }) ?? '';
    const session = item.origin_session_id ? sessions.get(item.origin_session_id) : undefined;
    item.origin_session_title = session && openable.has(session.sessionId) ? session.title : null;
  }
}
