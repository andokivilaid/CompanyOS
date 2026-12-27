/**
 * What still starts a deleted Bot outside kortix.yaml: the rows of the
 * triggers its delete removed, the runtime triggers that start it
 * (`kortix triggers add`), and the reminders of its sessions. The rows go;
 * a reminder belongs to a session that stays, so it is paused.
 */
import { projectTriggerRuntime } from '@kortix/db';
import { and, eq, isNull, like, sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { dropRetiredAppTriggers } from '../app-trigger-retire';
import { isRuntimeTriggerSlug } from '../runtime-triggers';
import type { ProjectRow } from '../serializers';
import { reconcileEventSubscriptionsFromCatalog } from '../../trigger-events/subscriptions';

export async function retireAgentTriggers(project: Pick<ProjectRow, 'projectId' | 'accountId'>, slug: string, removed: readonly string[]): Promise<void> {
  const { projectId, accountId } = project;
  const startsAgent = and(eq(projectTriggerRuntime.projectId, projectId), sql`${projectTriggerRuntime.scheduleSpec} ->> 'agent' = ${slug}`);
  const isReminder = sql`${projectTriggerRuntime.scheduleSpec} ->> 'reminder' is not null`;
  await db.update(projectTriggerRuntime).set({ enabled: false, nextFireAt: null, updatedAt: new Date() }).where(and(startsAgent, isReminder));
  const rows = await db
    .select({ slug: projectTriggerRuntime.slug })
    .from(projectTriggerRuntime)
    // A kortix.yaml slug has no `.`; a trigger pinned to a session is its session's.
    .where(and(
      startsAgent,
      like(projectTriggerRuntime.slug, '%.%'),
      isNull(projectTriggerRuntime.sessionId),
      sql`${projectTriggerRuntime.scheduleSpec} ->> 'pinnedSessionId' is null`,
      sql`${projectTriggerRuntime.scheduleSpec} ->> 'reminder' is null`,
      // An App target runs no agent.
      sql`${projectTriggerRuntime.scheduleSpec} -> 'target' ->> 'app' is null`,
    ));
  const gone = [...removed, ...rows.map((row) => row.slug).filter(isRuntimeTriggerSlug)];
  if (gone.length === 0) return;
  await dropRetiredAppTriggers(projectId, gone);
  await reconcileEventSubscriptionsFromCatalog(projectId, accountId);
}
