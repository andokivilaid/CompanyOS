/**
 * A Bot's own reminders (flag `kortix_v2_ux`, with `reminders` on).
 *
 * A Bot chat session, or a task session of that chat, sets a reminder on its
 * own session with its own token: `kortix board remind`, and the task's
 * `schedule` tool. The reminder is an ordinary session reminder
 * (lib/session-reminders.ts): the same row, caps and scheduler.
 *
 * The general reminder routes ask `project.session.start`, which an agent's
 * `kortix_permissions` list can leave out. These ask `project.read`, as the
 * chat post and the task plan do, and check the session here instead: a Bot
 * that may start no session still keeps the reminders of its own chat. It
 * reaches no other session.
 */
import { and, eq } from 'drizzle-orm';
import { projectSessions } from '@kortix/db/schema';
import { db } from '../../../shared/db';
import { logger } from '../../../lib/logger';
import { goalHeartbeatEditRefusal } from '../../goals/admission';
import type { ProjectRow } from '../serializers';
import {
  REMINDER_MAX_ACTIVE_PER_SESSION,
  countActiveSessionReminders,
  deleteSessionReminder,
  getSessionReminder,
  insertSessionReminderWithinCaps,
  listSessionReminders,
  newReminderId,
  parseReminderDraft,
  reminderSpec,
} from '../session-reminders';
import { upsertTriggerWatcher } from '../trigger-watchers';
import { ownSessionChat } from './messages';
import { AgentBotError, botInvalid, type BotActor } from './types';

type ReminderRow = Awaited<ReturnType<typeof listSessionReminders>>[number];

/** The session's agent, or `404 bot_not_found` when the session is gone. */
async function liveSessionAgent(projectId: string, sessionId: string): Promise<string> {
  const [row] = await db
    .select({ agentName: projectSessions.agentName, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.sessionId, sessionId)))
    .limit(1);
  const deleted = typeof (row?.metadata as Record<string, unknown> | null)?.deletedAt === 'string';
  if (!row || deleted) throw new AgentBotError(404, 'bot_not_found', 'This session is not an agent chat or one of its tasks.');
  return row.agentName ?? 'default';
}

/**
 * Set a reminder on the caller's own session. `body` is the reminder create
 * body: `prompt` and one of `in`, `at`, `every` or `cron` (`timezone` for cron).
 * `409 bot_reminder_limit` at the session or workspace cap.
 */
export async function createAgentChatReminder(
  project: ProjectRow,
  actor: BotActor,
  sessionId: string,
  body: Record<string, unknown>,
  now: Date = new Date(),
): Promise<ReminderRow> {
  const chat = await ownSessionChat(project, actor, sessionId);
  const agent = await liveSessionAgent(project.projectId, sessionId);
  const draft = parseReminderDraft(body, now);
  if ('error' in draft) throw botInvalid(draft.error);
  // Fast refusal; the locked insert below is the authoritative cap.
  if ((await countActiveSessionReminders(project.projectId, sessionId)) >= REMINDER_MAX_ACTIVE_PER_SESSION) {
    throw new AgentBotError(409, 'bot_reminder_limit', `This chat already has ${REMINDER_MAX_ACTIVE_PER_SESSION} active reminders. Cancel one first.`);
  }
  // No prompt author: the fire runs as the session's agent, as every agent-set reminder does.
  const spec = reminderSpec({ id: newReminderId(), sessionId, agent, draft, now });
  const inserted = await insertSessionReminderWithinCaps({ projectId: project.projectId, spec, createdBy: actor.userId, firstFireAt: draft.firstFireAt, now });
  if ('error' in inserted) throw new AgentBotError(409, 'bot_reminder_limit', inserted.error);
  // The person the chat belongs to hears when the reminder fails. Best effort: the reminder is stored.
  await upsertTriggerWatcher({ accountId: project.accountId, projectId: project.projectId, slug: spec.slug, userId: chat.userId }).catch((error) =>
    logger.warn('[agent-bots] reminder follow failed', { projectId: project.projectId, slug: spec.slug, error: error instanceof Error ? error.message : String(error) }),
  );
  return inserted.row;
}

/** The reminders on the caller's own session, oldest first. */
export async function listAgentChatReminders(project: ProjectRow, actor: BotActor, sessionId: string): Promise<ReminderRow[]> {
  await ownSessionChat(project, actor, sessionId);
  return listSessionReminders(project.projectId, sessionId);
}

/** Cancel one reminder of the caller's own session. `404 bot_reminder_not_found` for any other id. */
export async function deleteAgentChatReminder(project: ProjectRow, actor: BotActor, sessionId: string, reminderId: string): Promise<void> {
  await ownSessionChat(project, actor, sessionId);
  const row = await getSessionReminder(project.projectId, sessionId, reminderId);
  if (!row) throw new AgentBotError(404, 'bot_reminder_not_found', 'No reminder with this id on this chat.');
  // A goal's heartbeat is the API's own: a session never removes it (G05).
  const refusal = await goalHeartbeatEditRefusal(project.projectId, row.slug, true);
  if (refusal) throw new AgentBotError(403, 'bot_forbidden', refusal);
  await deleteSessionReminder(project.projectId, row.slug);
}
