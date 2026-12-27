import { logger } from '../../lib/logger';
import { runReviewRemindersTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 15 * 60_000;

// Leader only (flag `review_automation`): tells people about proposed changes
// that wait for review, on working day 2 and 5, between 09:00 and 17:00 UTC.
// At most one `review_waiting` row per person, project and UTC day (inbox
// dedupe key); each change's sent stage lives on the change
// (projects/review-waiting.ts). Fixed tick; fires once on start.
const worker = leaderTimer(async () => {
  try {
    await runWorkerTick('review-reminders', () => runReviewRemindersTick());
  } catch (err) {
    logger.error('[review reminders] tick failed', { error: String(err) });
  }
  return TICK_MS;
});

export const startReviewRemindersWorker = worker.start;
export const stopReviewRemindersWorker = worker.stop;
