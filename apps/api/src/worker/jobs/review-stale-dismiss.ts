import { logger } from '../../lib/logger';
import { runReviewStaleDismissTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 60 * 60_000;

// Leader only (flag `review_automation`): dismisses an open change request
// with no activity for `review_policy.stale_dismiss_days` (default 7) once its
// day-5 reminder went out, never while its session works. The work is kept
// and Reopen brings it back; nothing is merged because of its age
// (projects/review-waiting.ts). Fixed tick; fires once on start.
const worker = leaderTimer(async () => {
  try {
    await runWorkerTick('review-stale-dismiss', () => runReviewStaleDismissTick());
  } catch (err) {
    logger.error('[review dismiss] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startReviewStaleDismissWorker = worker.start;
export const stopReviewStaleDismissWorker = worker.stop;
