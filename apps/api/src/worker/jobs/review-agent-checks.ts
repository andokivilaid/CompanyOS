import { logger } from '../../lib/logger';
import { runReviewAgentChecksTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 2 * 60_000;

// Leader only (flag `review_outcome`): an agent's check of a submitted output
// runs in the process that took the request, so a restart loses it. This finds
// a check with no answer after 5 minutes and runs it again
// (projects/review-automation.ts). Fixed tick; fires once on start.
const worker = leaderTimer(async () => {
  try {
    await runWorkerTick('review-agent-checks', () => runReviewAgentChecksTick());
  } catch (err) {
    logger.error('[review checks] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startReviewAgentChecksWorker = worker.start;
export const stopReviewAgentChecksWorker = worker.stop;
