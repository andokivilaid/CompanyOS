import { sweepBotImessageRows } from '../../channels/imessage/cleanup';
import { answerStalePendingPrompts } from '../../channels/imessage/outbound';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * Every minute: answer iMessage prompts that failed before any turn ran them
 * (`answerStalePendingPrompts`, channels/imessage/outbound.ts), so the phone
 * hears "could not take your message" instead of nothing. Every hour: delete
 * pairing codes and throttle rows 24 h past use (`channels/imessage/cleanup.ts`),
 * at most 1000 rows per table a tick.
 */
const TICK_MS = 60_000;
const RETENTION_EVERY_MS = 60 * 60_000;

// replica-local: the leader's last retention sweep; a new leader sweeps on its first tick.
let lastRetentionAt = 0;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts).
const job = leaderTimer(async () => {
  try {
    await runWorkerTick('bot-imessage-cleanup', async () => {
      const answered = await answerStalePendingPrompts();
      if (answered > 0) logger.info('[bot-imessage-cleanup] answered failed prompts', { answered });
      if (Date.now() - lastRetentionAt < RETENTION_EVERY_MS) return answered;
      lastRetentionAt = Date.now();
      const result = await sweepBotImessageRows();
      if (result.codes + result.throttles > 0) logger.info('[bot-imessage-cleanup] deleted', { ...result });
      return answered + result.codes + result.throttles;
    });
  } catch (err) {
    logger.error('[bot-imessage-cleanup] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startBotImessageCleanup = job.start;
export const stopBotImessageCleanup = job.stop;
