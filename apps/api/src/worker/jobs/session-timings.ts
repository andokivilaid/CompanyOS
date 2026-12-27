import { deleteExpiredTimings, emitDuePromptTimings, emitDueStartTimings } from '../../projects/surface';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * Session speed records (`projects/speed/session-timings.ts`). Every minute:
 * send the records that waited a minute for a step that never came (a closed
 * tab, a box that never reported its boot), so PostHog gets every record
 * once. Every hour: delete records older than 90 days, at most 5000 a tick.
 */
const TICK_MS = 60_000;
const RETENTION_EVERY_MS = 60 * 60_000;

// replica-local: the leader's last retention sweep; a new leader sweeps on its first tick.
let lastRetentionAt = 0;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts).
const job = leaderTimer(async () => {
  try {
    await runWorkerTick('session-timings', async () => {
      const prompts = await emitDuePromptTimings();
      const starts = await emitDueStartTimings();
      if (Date.now() - lastRetentionAt < RETENTION_EVERY_MS) return prompts + starts;
      lastRetentionAt = Date.now();
      const deleted = await deleteExpiredTimings();
      if (deleted > 0) logger.info('[session-timings] deleted expired records', { deleted });
      return prompts + starts + deleted;
    });
  } catch (err) {
    logger.error('[session-timings] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startSessionTimings = job.start;
export const stopSessionTimings = job.stop;
