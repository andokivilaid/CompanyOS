/**
 * The iMessage channel's rows: pairings (`bot_handles`), single-use pairing
 * codes (`bot_pairing_codes`) and per-handle throttles (`bot_handle_throttle`).
 * Every limit lives in the database, so all API replicas share it.
 */
import { botHandles, botHandleThrottle, botPairingCodes, bots, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../../shared/db';

export type BotHandleRow = typeof botHandles.$inferSelect;
/** `db` or a transaction. */
export type StoreExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'delete'>;
export type ThrottleKind = 'pair_fail' | 'unknown_reply';
export interface ThrottleRule {
  windowMs: number;
  max: number;
  blockMs: number;
}

const PLATFORM = 'imessage';

/**
 * Five pairing attempts in 10 min from one handle; the fifth that fails
 * blocks pairing from it for an hour. An attempt is counted BEFORE its code
 * is tried, so a burst of texts gets at most five tries.
 */
export const PAIR_FAIL_RULE: ThrottleRule = { windowMs: 10 * 60_000, max: 5, blockMs: 60 * 60_000 };
/** An unknown handle gets one "isn't connected" reply per hour. */
export const UNKNOWN_REPLY_RULE: ThrottleRule = { windowMs: 60 * 60_000, max: 1, blockMs: 60 * 60_000 };

function handleKey(lineId: string, handle: string) {
  return and(eq(botHandles.platform, PLATFORM), eq(botHandles.lineId, lineId), eq(botHandles.handle, handle));
}

/**
 * Use a pairing code once: mark it used when it is unused and unexpired, and
 * return whom it pairs. Null for an unknown, used or expired code.
 */
export async function claimPairingCode(
  codeHash: string,
  now: Date = new Date(),
  executor: StoreExecutor = db,
): Promise<{ botId: string; userId: string } | null> {
  const [row] = await executor
    .update(botPairingCodes)
    .set({ usedAt: now })
    .where(and(eq(botPairingCodes.codeHash, codeHash), isNull(botPairingCodes.usedAt), gt(botPairingCodes.expiresAt, now)))
    .returning({ botId: botPairingCodes.botId, userId: botPairingCodes.userId });
  return row ?? null;
}

/**
 * The code is spent, and it paired exactly this handle with its Bot and
 * person: a retried job of the text that used it. Returns the Bot id, or null.
 */
export async function pairingReplayed(codeHash: string, lineId: string, handle: string): Promise<{ botId: string } | null> {
  const [row] = await db
    .select({ botId: botPairingCodes.botId })
    .from(botPairingCodes)
    .innerJoin(
      botHandles,
      and(handleKey(lineId, handle), eq(botHandles.botId, botPairingCodes.botId), eq(botHandles.userId, botPairingCodes.userId)),
    )
    .where(and(eq(botPairingCodes.codeHash, codeHash), isNotNull(botPairingCodes.usedAt)))
    .limit(1);
  return row ?? null;
}

export async function getBotHandle(lineId: string, handle: string): Promise<BotHandleRow | null> {
  const [row] = await db.select().from(botHandles).where(handleKey(lineId, handle)).limit(1);
  return row ?? null;
}

/** Pair a handle with a Bot, or move it to another Bot. Clears any pending answer and switch offer. */
export async function upsertBotHandle(
  row: { lineId: string; handle: string; botId: string; userId: string },
  executor: StoreExecutor = db,
): Promise<void> {
  const cleared = { pendingPromptKey: null, pendingSessionId: null, pendingSince: null, switchOfferedAt: null };
  await executor
    .insert(botHandles)
    .values({ platform: PLATFORM, lineId: row.lineId, handle: row.handle, botId: row.botId, userId: row.userId, ...cleared })
    .onConflictDoUpdate({
      target: [botHandles.platform, botHandles.lineId, botHandles.handle],
      set: { botId: row.botId, userId: row.userId, ...cleared },
    });
}

export async function deleteBotHandle(lineId: string, handle: string): Promise<void> {
  await db.delete(botHandles).where(handleKey(lineId, handle));
}

/** Record the newest unanswered prompt of a handle. Also stamps `last_message_at`. */
export async function setHandlePending(
  lineId: string,
  handle: string,
  p: { key: string; sessionId: string },
): Promise<void> {
  const now = new Date();
  await db
    .update(botHandles)
    .set({ pendingPromptKey: p.key, pendingSessionId: p.sessionId, pendingSince: now, lastMessageAt: now })
    .where(handleKey(lineId, handle));
}

/** Handles waiting for an answer from one session. Indexed (`idx_bot_handles_pending_session`). */
export async function pendingHandlesForSession(sessionId: string): Promise<BotHandleRow[]> {
  return db
    .select()
    .from(botHandles)
    .where(and(eq(botHandles.platform, PLATFORM), eq(botHandles.pendingSessionId, sessionId)));
}

/** Clear a pending answer only if it is still `key`. True for the one caller that cleared it. */
export async function clearHandlePending(
  lineId: string,
  handle: string,
  key: string,
  executor: StoreExecutor = db,
): Promise<boolean> {
  const rows = await executor
    .update(botHandles)
    .set({ pendingPromptKey: null, pendingSessionId: null, pendingSince: null })
    .where(and(handleKey(lineId, handle), eq(botHandles.pendingPromptKey, key)))
    .returning({ handle: botHandles.handle });
  return rows.length > 0;
}

export async function setSwitchOffered(lineId: string, handle: string, at: Date | null): Promise<void> {
  await db.update(botHandles).set({ switchOfferedAt: at }).where(handleKey(lineId, handle));
}

/**
 * Count one hit in the handle's window for `kind`, in one upsert, and return
 * the new count. Concurrent hits serialize on the row, so each sees its own
 * count. A window older than `rule.windowMs` restarts at 1, but never while
 * the handle is blocked: a blocked handle keeps counting past `rule.max`. The
 * hit that reaches exactly `rule.max` blocks the handle for `rule.blockMs`;
 * later hits do not extend the block. `first`: this hit opened its window.
 */
export async function hitThrottle(
  lineId: string,
  handle: string,
  kind: ThrottleKind,
  rule: ThrottleRule,
): Promise<{ count: number; blocked: boolean; first: boolean }> {
  const t = botHandleThrottle;
  const windowMs = Math.max(0, Math.round(rule.windowMs));
  const blockMs = Math.max(0, Math.round(rule.blockMs));
  const expired = sql`(${t.windowStartedAt} < now() - (${windowMs}::bigint * interval '1 millisecond') AND (${t.blockedUntil} IS NULL OR ${t.blockedUntil} <= now()))`;
  const nextCount = sql`CASE WHEN ${expired} THEN 1 ELSE ${t.count} + 1 END`;
  const [row] = await db
    .insert(t)
    .values({
      platform: PLATFORM,
      lineId,
      handle,
      kind,
      windowStartedAt: sql`now()`,
      count: 1,
      blockedUntil: rule.max <= 1 ? sql`now() + (${blockMs}::bigint * interval '1 millisecond')` : null,
    })
    .onConflictDoUpdate({
      target: [t.platform, t.lineId, t.handle, t.kind],
      set: {
        count: nextCount,
        windowStartedAt: sql`CASE WHEN ${expired} THEN now() ELSE ${t.windowStartedAt} END`,
        blockedUntil: sql`CASE WHEN ${nextCount} = ${rule.max} THEN now() + (${blockMs}::bigint * interval '1 millisecond') ELSE ${t.blockedUntil} END`,
      },
    })
    .returning({ count: t.count, blockedUntil: t.blockedUntil });
  const count = row?.count ?? 1;
  const blocked = Boolean(row?.blockedUntil && row.blockedUntil.getTime() > Date.now());
  return { count, blocked, first: count === 1 };
}

/** The lifecycle status of a prompt by its idempotency key, or null when the row is gone. */
export async function promptStatusByKey(
  idempotencyKey: string,
): Promise<(typeof sessionLifecycleCommands.$inferSelect)['status'] | null> {
  const [row] = await db
    .select({ status: sessionLifecycleCommands.status })
    .from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.idempotencyKey, idempotencyKey))
    .limit(1);
  return row?.status ?? null;
}

/** The Bot whose chat is `sessionId`, or null. */
export async function botForSession(sessionId: string): Promise<{ botId: string; name: string; projectId: string } | null> {
  const [row] = await db
    .select({ botId: bots.botId, name: bots.name, projectId: bots.projectId })
    .from(bots)
    .where(eq(bots.currentSessionId, sessionId))
    .limit(1);
  return row ?? null;
}

/** A Bot's name and project, or null. */
export async function botById(botId: string): Promise<{ name: string; projectId: string } | null> {
  const [row] = await db.select({ name: bots.name, projectId: bots.projectId }).from(bots).where(eq(bots.botId, botId)).limit(1);
  return row ?? null;
}

/**
 * Handles whose pending prompt can no longer get a turn's answer: its
 * lifecycle row failed, was dead-lettered or is gone, and it has waited at
 * least `minAgeMs`. No turn starts for such a prompt, so no turn end answers
 * it (`answerStalePendingPrompts` in outbound.ts does). At most `limit` rows.
 */
export async function stalePendingHandles(minAgeMs: number, limit: number): Promise<BotHandleRow[]> {
  const rows = await db
    .select({ handle: botHandles })
    .from(botHandles)
    .leftJoin(sessionLifecycleCommands, eq(sessionLifecycleCommands.idempotencyKey, botHandles.pendingPromptKey))
    .where(
      and(
        eq(botHandles.platform, PLATFORM),
        // Set together with the key; the partial index `idx_bot_handles_pending_session` covers it.
        isNotNull(botHandles.pendingSessionId),
        isNotNull(botHandles.pendingPromptKey),
        lt(botHandles.pendingSince, sql`now() - (${Math.max(0, Math.round(minAgeMs))}::bigint * interval '1 millisecond')`),
        sql`(${sessionLifecycleCommands.commandId} IS NULL OR ${sessionLifecycleCommands.status} IN ('failed', 'dead_lettered'))`,
      ),
    )
    .limit(limit);
  return rows.map((row) => row.handle);
}
