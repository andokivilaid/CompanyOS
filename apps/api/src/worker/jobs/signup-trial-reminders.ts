import { runSignupTrialRemindersTick } from '../../billing/services/signup-trial-reminders';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const TICK_MS = 5 * 60_000;

// Leader only, serial: the reminder emails of a signup trial Checkout left
// without a card, an hour and a day after (billing/services/signup-trial-reminders.ts).
// Each send claims its step in the row first, so a leader change never sends
// one twice. Fires once on start.
const worker = leaderTimer(async () => {
  try {
    await runWorkerTick('signup-trial-reminders', () => runSignupTrialRemindersTick());
  } catch (err) {
    logger.error('[signup trial reminders] tick failed', { error: String(err) });
  }
  return TICK_MS;
}, { name: 'signup-trial-reminders' });

/** Runs where Kortix bills and the signup trial is on. */
export function startSignupTrialRemindersWorker(): void {
  if (!config.KORTIX_BILLING_INTERNAL_ENABLED || !config.KORTIX_SIGNUP_TRIAL_ENABLED) return;
  worker.start();
}

export const stopSignupTrialRemindersWorker = worker.stop;
