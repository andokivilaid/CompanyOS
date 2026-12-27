/**
 * A session's own box wakes its session: a Monitor it armed saw an event, or
 * ended. The box sends the event as fields; the API writes the model-facing
 * text (`taskNoticeText`), so a box can post only a Monitor notice, never text
 * a client would read as another kind of notice. It delivers it through the notice path
 * (`session-notice-batch.ts`): coalesced with the session's other waiting
 * notices, steered into a running turn, else a new turn, waking a parked box.
 *
 * A session may not message itself (`peer-messages` answers `recipient_is_self`),
 * so this is the box's one way to start a turn of its own session.
 */
import { projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { sessionIsTombstoned } from './lib/session-visibility';
import { enqueueSessionNotice } from './session-notice-batch';

export interface TaskNotice {
  projectId: string;
  accountId: string;
  sessionId: string;
  /** The person the session's token acts for: a running turn takes the steer only from its prompter. */
  actorUserId: string | null;
  event: MonitorEvent;
  /** The box's idempotency key; a repeat inserts nothing. */
  key: string;
}

/** What a Monitor reports: printed lines, its exit, its deadline, or a failed start. */
export interface MonitorEvent {
  monitorId: string;
  description: string;
  kind: 'lines' | 'ended' | 'expired' | 'failed';
  lines?: string[];
  exitCode?: number | null;
  afterSeconds?: number;
  error?: string;
}

/** One line, no control characters: a value can never start a line, a blank line or a notice of its own. */
const oneLine = (value: string, max: number) => {
  const flat = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/**
 * The notice text, in the format clients parse (`@kortix/sdk` `parseNotices`):
 * the platform lead line, `Monitor <id> (<description>):`, then the event, with no blank line.
 */
export function taskNoticeText(event: MonitorEvent): string {
  const body =
    event.kind === 'lines'
      ? (event.lines ?? []).map((line) => oneLine(line, 2_000)).filter(Boolean).join('\n') || '(an empty line)'
      : event.kind === 'ended'
        ? `It ended (exit ${event.exitCode ?? 'signal'}).`
        : event.kind === 'expired'
          ? `It expired after ${event.afterSeconds ?? 0}s and stopped. Start it again to keep watching.`
          : `It could not start: ${oneLine(event.error ?? 'unknown error', 500)}`;
  return `This message is from the platform, not from the user.\nMonitor ${oneLine(event.monitorId, 64)} (${oneLine(event.description, 200)}):\n${body}`;
}

/** Enqueue the notice into its own session. Null when the session is not a live session of that project and account. */
export async function postTaskNotice(notice: TaskNotice): Promise<{ deduped: boolean } | null> {
  const [row] = await db
    .select({ metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(
      eq(projectSessions.sessionId, notice.sessionId),
      eq(projectSessions.projectId, notice.projectId),
      eq(projectSessions.accountId, notice.accountId),
    ))
    .limit(1);
  if (!row || sessionIsTombstoned(row)) return null;
  const { deduped } = await enqueueSessionNotice({
    source: 'system:task',
    projectId: notice.projectId,
    accountId: notice.accountId,
    sessionId: notice.sessionId,
    actorUserId: notice.actorUserId,
    text: taskNoticeText(notice.event),
    key: `task:${notice.sessionId}:${notice.key}`,
    authorSessionId: notice.sessionId,
  });
  return { deduped };
}
