import { ensureManagedEmailWebhookEvents, reconcileManagedInboxEmails, runEmailInboxRentSweep } from '../../channels/email/billing';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const INTERVAL_MS = 15 * 60_000;

// Leader only, serial: every 15 minutes, charge each managed email inbox's
// 30-day rent whose period came, then read each inbox's recent mail back from
// Resend and charge any email its webhook did not (channels/email/billing.ts).
// The first pass also makes sure the managed-team webhook sends sent mail too.
const worker = leaderTimer(async () => {
  await ensureManagedEmailWebhookEvents().catch((err) =>
    logger.warn('[email] managed webhook events not updated', { error: err instanceof Error ? err.message : String(err) }),
  );
  await runWorkerTick('email-billing', async () => ({
    ...(await runEmailInboxRentSweep()),
    ...(await reconcileManagedInboxEmails()),
  }));
  return INTERVAL_MS;
}, { name: 'email-billing' });

/** Runs where Kortix charges for usage and offers managed inboxes. */
export function startEmailBillingWorker(): void {
  if (!config.KORTIX_BILLING_INTERNAL_ENABLED || !config.RESEND_MANAGED_EMAIL_ENABLED || !config.RESEND_API_KEY) return;
  worker.start();
}

export const stopEmailBillingWorker = worker.stop;
