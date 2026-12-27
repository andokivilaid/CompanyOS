/**
 * The Apps of a channel: live Apps of the project with a deployment made from
 * a thread of that channel (`app_deployments.source_session_id` →
 * `project_sessions.space_id`). Derived, nothing stored. An App never
 * deployed from a thread is in no channel.
 */
import { appDeployments, apps, projectSessions } from '@kortix/db';
import { and, desc, eq, exists, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { appsOpenableByUser, filterAppsVisibleToUser } from './access';
import { actingAgentOf } from '../iam/acting-writer';
import type { Actor } from '../iam/actor';
import { agentMayOpenApp } from '../iam/agent-scope';

type AppRow = typeof apps.$inferSelect;

/**
 * The rows the caller may see AND open, and the openable set `appsJson`
 * takes. The project Apps list and a channel's Apps both filter through it:
 * no card that is listed and then refuses to open.
 */
export async function accessibleApps(rows: AppRow[], viewer: string | { userId: string; actor?: Actor | null }) {
  // An agent acting as itself sees and opens by its own access: the Apps its
  // `apps` grant names, and what the policy gives its service account.
  const agent = typeof viewer === 'string' ? null : actingAgentOf(viewer.actor);
  const userId = typeof viewer === 'string' ? viewer : agent?.serviceAccountId ?? viewer.userId;
  const visible = await filterAppsVisibleToUser(rows, userId);
  const openable = await appsOpenableByUser(visible, userId);
  if (agent?.grant) {
    for (const row of rows) if (agentMayOpenApp(agent.grant, row.slug)) openable.add(row.appId);
  }
  return { rows: rows.filter((row) => openable.has(row.appId)), openable };
}

/** The channel's Apps the caller may open, newest first. */
export async function spaceApps(projectId: string, spaceId: string, userId: string) {
  const fromSpace = db
    .select({ one: sql`1` })
    .from(appDeployments)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, appDeployments.sourceSessionId))
    .where(and(eq(appDeployments.appId, apps.appId), eq(projectSessions.spaceId, spaceId)));
  const rows = await db
    .select()
    .from(apps)
    .where(and(eq(apps.projectId, projectId), isNull(apps.deletedAt), exists(fromSpace)))
    .orderBy(desc(apps.createdAt));
  return accessibleApps(rows, userId);
}

/**
 * The condition "a session of `agentName` deployed this App": the App list's
 * `made_by_agent` filter. Derived from `app_deployments.source_session_id` →
 * `project_sessions.agent_name`, like a channel's Apps. Nothing stored.
 */
export function madeByAgent(agentName: string) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(appDeployments)
      .innerJoin(projectSessions, eq(projectSessions.sessionId, appDeployments.sourceSessionId))
      .where(and(eq(appDeployments.appId, apps.appId), eq(projectSessions.agentName, agentName))),
  );
}
