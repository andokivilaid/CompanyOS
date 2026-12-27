/**
 * An agent's message to another session was given up (dead-lettered): tell the
 * agent that sent it.
 *
 * The send answered the agent at admission (`202`), before any delivery ran, so
 * a delivery that fails later — a refusal at the proxy, a box that never came
 * back — left the agent believing the other session had its message. It waited
 * for an answer that could not come. The failed row shows in the target's
 * inbox, which the sending agent never reads.
 *
 * The notice goes only for a message an agent sent deliberately: a prompt
 * through the prompt route, a first prompt of a session it started, a
 * `send_message`. A platform notice (`noticeBatch`: subagent reports, idle
 * notices, this notice itself) never sends one, so a notice cannot answer a
 * notice and two sessions that refuse each other cannot ping-pong.
 */
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import type { SessionLifecycleCommandRow } from './store';

/** The row whose author hears about its dead-letter, or null. Pure. */
export function undeliveredAuthorSessionId(
  row: Pick<SessionLifecycleCommandRow, 'commandType' | 'sessionId' | 'payload'>,
): string | null {
  if (row.commandType !== 'continue_session' || !row.sessionId) return null;
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  if (payload.noticeBatch === true) return null;
  const author = payload.authorSessionId;
  if (typeof author !== 'string' || author.length === 0 || author === row.sessionId) return null;
  return author;
}

/** The notice text the author session reads. Pure. */
export function undeliveredNoticeText(input: { targetSessionId: string; error: string }): string {
  return [
    'A message you sent to another session was not delivered. This message is from the platform, not from the user.',
    `session_id: ${input.targetSessionId}`,
    `reason: ${input.error.slice(0, 300)}`,
    '',
    'That session never received the message and will not answer it. Do not wait for a reply.',
  ].join('\n');
}

/** Enqueue the notice. Never throws: a lost notice must not fail the dead-letter. */
export async function notifyAuthorOfUndeliveredMessage(
  row: Pick<SessionLifecycleCommandRow, 'commandId' | 'commandType' | 'sessionId' | 'payload' | 'actorUserId'>,
  error: string,
): Promise<boolean> {
  const author = undeliveredAuthorSessionId(row);
  if (!author) return false;
  try {
    // The author's own project: a `send_message` may cross projects.
    const [sender] = await db
      .select({ projectId: projectSessions.projectId, accountId: projectSessions.accountId })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, author))
      .limit(1);
    if (!sender) return false;
    // Dynamic: the notice batcher imports the session-lifecycle index, which imports this module's caller.
    const { enqueueSessionNotice } = await import('../session-notice-batch');
    await enqueueSessionNotice({
      source: 'system:peer-message',
      projectId: sender.projectId,
      accountId: sender.accountId,
      sessionId: author,
      // The person the author's turn acted as when it sent the message.
      actorUserId: row.actorUserId ?? null,
      text: undeliveredNoticeText({ targetSessionId: row.sessionId!, error }),
      key: `undelivered:${row.commandId}`,
      // The session the notice is about, for the transcript's author.
      authorSessionId: row.sessionId,
    });
    return true;
  } catch (err) {
    logger.warn('[session-lifecycle] undelivered-message notice not enqueued', {
      command_id: row.commandId,
      author_session_id: author,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
