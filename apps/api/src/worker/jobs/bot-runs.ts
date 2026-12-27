import { logger } from '../../lib/logger';
import { sweepStaleAgentChatRuns, sweepStaleBotRuns } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * Every 10 minutes: settle Bot runs whose session ended without a subagent
 * notice: the v0 runs (`projects/lib/bots/runs.ts`) and the v1 child runs of
 * Bot chats (`projects/lib/agent-bots/runs.ts`). One statement each, at most
 * 500 rows a tick each. Both tables stay empty while `kortix_v2_ux` is off.
 */
const TICK_MS = 10 * 60_000;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts).
const job = leaderTimer(async () => {
  try {
    await runWorkerTick('bot-runs', async () => {
      const result = await sweepStaleBotRuns();
      const v1 = await sweepStaleAgentChatRuns();
      if (result.settled > 0 || v1.settled > 0) logger.info('[bot-runs] settled stale runs', { settled: result.settled, agent_chat_settled: v1.settled });
      return result.settled + v1.settled;
    });
  } catch (err) {
    logger.error('[bot-runs] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startBotRunsJob = job.start;
export const stopBotRunsJob = job.stop;
