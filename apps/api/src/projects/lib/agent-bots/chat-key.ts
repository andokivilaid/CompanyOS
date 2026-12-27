/**
 * The idempotency key of a Bot chat session create (v1, flag `kortix_v2_ux`).
 * The rule of v0 (`lib/bots/chat-key.ts`), keyed on the chat: one chat per
 * (agent, person).
 */
import { sessionLifecycleCommands } from '@kortix/db';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import { db } from '../../../shared/db';

/** The base key of generation `generation` of chat `chatId`. Pure. */
export function agentChatBaseKey(chatId: string, generation: number): string {
  return `agent-chat:${chatId}:${generation}`;
}

/**
 * The newest failed attempt among `keys` (the base key is attempt 0, then
 * `<base>:retry-<n>`), or -1 when none failed. Pure.
 */
export function newestFailedAttempt(base: string, keys: ReadonlyArray<string | null>): number {
  let newest = -1;
  for (const key of keys) {
    if (!key) continue;
    const attempt = key === base ? 0 : key.startsWith(`${base}:retry-`) ? Number(key.slice(`${base}:retry-`.length)) : Number.NaN;
    if (Number.isSafeInteger(attempt) && attempt > newest) newest = attempt;
  }
  return newest;
}

/**
 * The key of the next create of generation `generation` of the chat.
 *
 * `agent-chat:<chat_id>:<generation>`, and the generation moves only after a
 * create succeeds. A create that failed or was dead-lettered replays its error
 * to every later caller of the same key, so one failure would block the chat.
 * After the newest failed attempt `n` the next key is `<base>:retry-<n + 1>`.
 * A queued, running or succeeded create keeps its key: concurrent opens still
 * converge on one create, and a succeeded create's session is adopted.
 */
export async function agentChatCreateKey(projectId: string, chatId: string, generation: number): Promise<string> {
  const base = agentChatBaseKey(chatId, generation);
  const failed = await db
    .select({ key: sessionLifecycleCommands.idempotencyKey })
    .from(sessionLifecycleCommands)
    .where(
      and(
        eq(sessionLifecycleCommands.projectId, projectId),
        eq(sessionLifecycleCommands.commandType, 'create_session'),
        inArray(sessionLifecycleCommands.status, ['failed', 'dead_lettered']),
        or(eq(sessionLifecycleCommands.idempotencyKey, base), like(sessionLifecycleCommands.idempotencyKey, `${base}:retry-%`)),
      ),
    );
  const newest = newestFailedAttempt(base, failed.map((row) => row.key));
  return newest < 0 ? base : `${base}:retry-${newest + 1}`;
}
