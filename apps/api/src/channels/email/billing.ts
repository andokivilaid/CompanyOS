import { EMAIL_INBOX_MONTHLY_PRICE_USD, EMAIL_MESSAGE_PRICE_USD } from '../../billing/services/tiers';
import { settleAndCheckAutoTopup } from '../../billing/services/wallet-debits';
import { wallet } from '../../billing/wallet';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { creditGateExemptEnv } from '../../router/services/credit-gate-env';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import {
  emailUpstreamStatus,
  ensureResendInboxWebhook,
  getResendThreadEmail,
  listResendInboxThreads,
  listResendThreadEmails,
  type ResendThreadEmail,
} from '../resend-email-api';
import {
  emailInboxBillingCursor,
  emailInboxRentState,
  listAllManagedEmailInboxRows,
  setEmailInboxBillingCursor,
  setEmailInboxRentState,
} from './installs';

/**
 * A Kortix-managed inbox is charged exactly what Resend charges Kortix for it
 * (prices in billing/services/tiers.ts), never more:
 *
 *   - Rent: one month when the inbox is created (period 0), then one at each
 *     30-day anniversary while it exists (`runEmailInboxRentSweep`).
 *   - Each email Resend counts: a received email is one; a sent email is one
 *     per recipient (to, cc and bcc), as Resend counts it ("Multiple To, CC,
 *     or BCC recipients count as separate emails", resend.com pricing,
 *     2026-12-05). Mail the sender policy refuses still counts at Resend, so
 *     it is charged too.
 *
 * Two paths charge an email, with one wallet key (`email:message:<email id>`),
 * so an email is charged once whichever comes first: the webhook as it
 * arrives (`chargeReceivedInboxEmail`, `chargeSentInboxEmail`), and the sweep
 * that reads each inbox's threads back from Resend (`reconcileManagedInboxEmails`),
 * which catches an event that never arrived. A sent email is read from the
 * inbox's own thread: its recipients come from Resend's record, and mail
 * another sender of the team wrote to the inbox (reported as sent) is not
 * there, so it is never charged.
 *
 * Usage has happened when it is charged, so a charge settles and may take the
 * wallet below zero; the balance gate is before a new inbox
 * (`emailInboxSpendRefusal`). An inbox on the workspace's own Resend key costs
 * Kortix nothing and is never charged.
 */

const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

/** Billing is on for Kortix-managed deployments; self-host runs on its own Resend key and charges nothing. */
function billingOn(): boolean {
  return config.KORTIX_BILLING_INTERNAL_ENABLED && !creditGateExemptEnv();
}

/** The price a managed inbox shows before it is created; null where nothing is charged. */
export function managedEmailPrice(): { inbox_monthly_usd: number; email_usd: number } | null {
  return billingOn() ? { inbox_monthly_usd: EMAIL_INBOX_MONTHLY_PRICE_USD, email_usd: EMAIL_MESSAGE_PRICE_USD } : null;
}

async function charge(input: { projectId: string; amount: number; description: string; key: string }): Promise<boolean> {
  if (!billingOn()) return true;
  const accountId = await accountKeyOfWorkspace(input.projectId);
  if (!accountId) return false;
  await settleAndCheckAutoTopup({
    accountId,
    amount: input.amount,
    description: input.description,
    kind: 'usage',
    key: { request: input.key },
  });
  return true;
}

/** Why a new managed inbox is refused (an empty wallet), or null. */
export async function emailInboxSpendRefusal(projectId: string): Promise<string | null> {
  if (!billingOn()) return null;
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return 'the workspace has no billing account';
  const balance = await wallet.balance(accountId).catch(() => null);
  if (balance && balance.balance <= 0) return 'The workspace has no credits left. Add credits to create a Kortix inbox.';
  return null;
}

/** The bare address of `Name <address>` or `address`, lower case. */
function bareAddress(value: string): string {
  const v = value.trim().toLowerCase();
  const open = v.lastIndexOf('<');
  const close = v.lastIndexOf('>');
  return open !== -1 && close > open ? v.slice(open + 1, close).trim() : v;
}

/**
 * How many emails Resend counts for one email of an inbox's thread: one when
 * it was received, one per distinct recipient (to, cc, bcc) when it was sent.
 */
export function billedEmailCount(email: Pick<ResendThreadEmail, 'direction' | 'to' | 'cc' | 'bcc'>): number {
  if (email.direction !== 'outbound') return 1;
  const recipients = new Set([...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])].map(bareAddress).filter(Boolean));
  return Math.max(1, recipients.size);
}

/**
 * Whether the inbox itself sent the email. Resend also lists, for a moment, a
 * message another sender of the team (Kortix's transactional mail, another
 * managed inbox) wrote to this inbox as an outbound email of its thread, and
 * reports it as `inbox.email.sent`; its sender is not this inbox, and the
 * sender's own inbox pays for it.
 */
export function sentByInbox(email: Pick<ResendThreadEmail, 'direction' | 'from'>, inboxAddress: string): boolean {
  return email.direction === 'outbound' && bareAddress(email.from ?? '') === inboxAddress.trim().toLowerCase();
}

/** Charge one email of a managed inbox, once (the wallet key is the email id). */
async function chargeEmail(input: {
  projectId: string;
  emailId: string;
  direction: 'received' | 'sent';
  count: number;
}): Promise<void> {
  await charge({
    projectId: input.projectId,
    amount: Math.round(input.count * EMAIL_MESSAGE_PRICE_USD * 1e6) / 1e6,
    description:
      input.direction === 'received'
        ? 'Email: received'
        : `Email: sent to ${input.count} recipient${input.count === 1 ? '' : 's'}`,
    key: `email:message:${input.emailId}`,
  });
}

function logFailure(message: string, fields: Record<string, unknown>, err: unknown): void {
  logger.warn(message, { ...fields, error: err instanceof Error ? err.message : String(err) });
}

/** A received email of a managed inbox: one email. A failure is logged; the sweep charges it later. */
export async function chargeReceivedInboxEmail(input: { projectId: string; inboxId: string; emailId: string }): Promise<void> {
  await chargeEmail({ projectId: input.projectId, emailId: input.emailId, direction: 'received', count: 1 }).catch((err) =>
    logFailure('[email] received email charge failed', { inboxId: input.inboxId, emailId: input.emailId }, err),
  );
}

/**
 * A sent email of a managed inbox, read back from the inbox's thread at
 * Resend: one email per recipient. An email that is not in the thread (another
 * sender of the team writing to the inbox) is not the inbox's and costs
 * nothing here. A failed read is logged; the sweep charges it later.
 */
export async function chargeSentInboxEmail(
  input: { projectId: string; inboxId: string; inboxAddress: string; threadId: string; emailId: string },
  apiKey: string | undefined = config.RESEND_API_KEY,
): Promise<'charged' | 'not_sent_by_inbox' | 'failed'> {
  if (!billingOn() || !apiKey) return 'failed';
  let email: ResendThreadEmail;
  try {
    email = await getResendThreadEmail({ apiKey, inboxId: input.inboxId, threadId: input.threadId, emailId: input.emailId });
  } catch (err) {
    if (emailUpstreamStatus(err) === 404) return 'not_sent_by_inbox';
    logFailure('[email] sent email read failed', { inboxId: input.inboxId, emailId: input.emailId }, err);
    return 'failed';
  }
  if (!sentByInbox(email, input.inboxAddress)) return 'not_sent_by_inbox';
  try {
    await chargeEmail({ projectId: input.projectId, emailId: input.emailId, direction: 'sent', count: billedEmailCount(email) });
    return 'charged';
  } catch (err) {
    logFailure('[email] sent email charge failed', { inboxId: input.inboxId, emailId: input.emailId }, err);
    return 'failed';
  }
}

/** Charge one 30-day period of a managed inbox, once (the wallet key is the account and the period). */
export async function chargeEmailInboxRent(input: { projectId: string; connectionId: string; email: string; period: number }): Promise<boolean> {
  return charge({
    projectId: input.projectId,
    amount: EMAIL_INBOX_MONTHLY_PRICE_USD,
    description: `Email inbox ${input.email}, 30 days`,
    key: `email:rent:${input.connectionId}:${input.period}`,
  });
}

/**
 * The first period, charged right after the inbox is created. A failed charge
 * leaves the period due now, so the next sweep charges it.
 */
export async function startEmailInboxRent(input: { projectId: string; connectionId: string; email: string }, now = new Date()): Promise<void> {
  if (!billingOn()) return;
  const charged = await chargeEmailInboxRent({ ...input, period: 0 }).catch((err) => {
    logger.warn('[email] first inbox charge failed', { connectionId: input.connectionId, error: err instanceof Error ? err.message : String(err) });
    return false;
  });
  await setEmailInboxRentState(
    input.connectionId,
    charged ? { period: 1, nextAt: new Date(now.getTime() + PERIOD_MS).toISOString() } : { period: 0, nextAt: now.toISOString() },
  );
  // The sweep reads the inbox's mail from its creation on.
  await setEmailInboxBillingCursor(input.connectionId, now);
}

/**
 * The rent sweep (worker/jobs/email-billing.ts): charges every managed inbox
 * whose period came. An inbox created before billing started gets its first
 * period now.
 */
export async function runEmailInboxRentSweep(now = new Date()): Promise<{ rents: number }> {
  let rents = 0;
  for (const row of await listAllManagedEmailInboxRows()) {
    const rent = emailInboxRentState(row.metadata) ?? { period: 0, nextAt: now.toISOString() };
    if (new Date(rent.nextAt) > now) continue;
    const email = typeof row.metadata.email === 'string' ? row.metadata.email : 'inbox';
    const ok = await chargeEmailInboxRent({ projectId: row.projectId, connectionId: row.connectionId, email, period: rent.period }).catch((err) => {
      // The next sweep charges it: the wallet key makes the retry safe.
      logger.warn('[email] inbox rent charge failed', { connectionId: row.connectionId, error: err instanceof Error ? err.message : String(err) });
      return false;
    });
    if (!ok) continue;
    // Periods missed while the worker was down are charged one per sweep until the inbox is current.
    const next = new Date(new Date(rent.nextAt).getTime() + PERIOD_MS).toISOString();
    await setEmailInboxRentState(row.connectionId, { period: rent.period + 1, nextAt: next });
    rents++;
  }
  return { rents };
}

/**
 * Add `inbox.email.sent` to this environment's managed-team webhook, once per
 * process. Webhooks made before sent mail was charged send only received mail
 * (`ensureResendInboxWebhook` updates one in place, keeping its secret).
 */
let managedWebhookCurrent = false;
export async function ensureManagedEmailWebhookEvents(): Promise<boolean> {
  if (managedWebhookCurrent) return true;
  const base = config.KORTIX_URL?.replace(/\/+$/, '');
  if (!config.RESEND_MANAGED_EMAIL_ENABLED || !config.RESEND_API_KEY || !config.RESEND_MANAGED_DOMAIN || !base) return false;
  await ensureResendInboxWebhook(config.RESEND_API_KEY, `${base}/v1/webhooks/email/resend`);
  managedWebhookCurrent = true;
  return true;
}

/** How far back each sweep reads again, for mail Resend stamped just before the previous sweep's start. */
const RECONCILE_OVERLAP_MS = 15 * 60 * 1000;

/**
 * Read each managed inbox's threads back from Resend and charge every email
 * active since the inbox's last sweep (worker/jobs/email-billing.ts). It
 * catches an email whose webhook never arrived; one the webhook charged
 * replays its wallet key and costs nothing more. An inbox this sweep has not
 * read yet (made before it existed) starts from now: mail from before billing
 * is never charged. A failed read keeps the inbox's cursor, so the next sweep
 * reads the same window again.
 */
export async function reconcileManagedInboxEmails(
  now = new Date(),
  apiKey: string | undefined = config.RESEND_API_KEY,
): Promise<{ inboxes: number; emails: number }> {
  if (!billingOn() || !apiKey) return { inboxes: 0, emails: 0 };
  let inboxes = 0;
  let emails = 0;
  for (const row of await listAllManagedEmailInboxRows()) {
    const inboxId = typeof row.metadata.inbox_id === 'string' ? row.metadata.inbox_id : '';
    if (!inboxId) continue;
    const cursor = emailInboxBillingCursor(row.metadata);
    if (!cursor) {
      await setEmailInboxBillingCursor(row.connectionId, now);
      continue;
    }
    const since = cursor.getTime() - RECONCILE_OVERLAP_MS;
    try {
      const inboxAddress = typeof row.metadata.email === 'string' ? row.metadata.email : '';
      emails += await chargeInboxSince({ projectId: row.projectId, inboxId, inboxAddress, since, apiKey });
      await setEmailInboxBillingCursor(row.connectionId, now);
      inboxes++;
    } catch (err) {
      logFailure('[email] inbox reconcile failed', { connectionId: row.connectionId }, err);
    }
  }
  return { inboxes, emails };
}

/** Charge every email of the inbox stamped at or after `since`. Threads come most recently active first. */
async function chargeInboxSince(input: { projectId: string; inboxId: string; inboxAddress: string; since: number; apiKey: string }): Promise<number> {
  let charged = 0;
  let afterThread: string | undefined;
  for (;;) {
    const threads = await listResendInboxThreads(input.apiKey, input.inboxId, afterThread);
    for (const thread of threads.data) {
      if (thread.received_at && Date.parse(thread.received_at) < input.since) return charged;
      let afterEmail: string | undefined;
      for (;;) {
        const page = await listResendThreadEmails(input.apiKey, input.inboxId, thread.id, afterEmail);
        for (const email of page.data) {
          if (email.received_at && Date.parse(email.received_at) < input.since) continue;
          if (email.direction !== 'inbound' && !sentByInbox(email, input.inboxAddress)) continue;
          await chargeEmail({
            projectId: input.projectId,
            emailId: email.id,
            direction: email.direction === 'inbound' ? 'received' : 'sent',
            count: billedEmailCount(email),
          });
          charged++;
        }
        if (!page.has_more || page.data.length === 0) break;
        afterEmail = page.data[page.data.length - 1]!.id;
      }
    }
    if (!threads.has_more || threads.data.length === 0) return charged;
    afterThread = threads.data[threads.data.length - 1]!.id;
  }
}
