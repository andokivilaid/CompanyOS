/**
 * Retention for the Bots-over-iMessage tables (job `bot-imessage-cleanup`).
 * Pairing codes live 15 min and throttle windows at most a few hours, so a row
 * 24 h past either is dead weight. `bot_handles` is never swept: a pairing
 * lasts until the person sends `stop`, removes it, or loses the Bot.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../shared/db';

/** Rows older than this past their expiry (codes) or window start (throttles) are deleted. */
const KEEP_MS = 24 * 60 * 60_000;
/** Rows deleted per table per call; the hourly tick drains a backlog over several runs. */
const SWEEP_BATCH = 1000;

function rowCount(result: unknown): number {
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] } | null | undefined)?.rows;
  return rows?.length ?? 0;
}

/** Delete pairing codes 24 h past expiry and throttle rows whose window started over 24 h ago and that block nothing. Bounded: 1000 rows per table per call. */
export async function sweepBotImessageRows(now: Date = new Date()): Promise<{ codes: number; throttles: number }> {
  const cutoff = new Date(now.getTime() - KEEP_MS).toISOString();
  const nowIso = now.toISOString();
  const codes = await db.execute(sql`
    DELETE FROM kortix.bot_pairing_codes
     WHERE ctid IN (
       SELECT ctid FROM kortix.bot_pairing_codes
        WHERE expires_at < ${cutoff}::timestamptz
        LIMIT ${SWEEP_BATCH}
     )
    RETURNING code_hash`);
  const throttles = await db.execute(sql`
    DELETE FROM kortix.bot_handle_throttle
     WHERE ctid IN (
       SELECT ctid FROM kortix.bot_handle_throttle
        WHERE window_started_at < ${cutoff}::timestamptz
          AND (blocked_until IS NULL OR blocked_until <= ${nowIso}::timestamptz)
        LIMIT ${SWEEP_BATCH}
     )
    RETURNING handle`);
  return { codes: rowCount(codes), throttles: rowCount(throttles) };
}
