/**
 * Reminder emails for a signup trial Checkout left without a card
 * (2026-12-17). About 7 in 10 people who reach the trial Checkout leave it
 * without entering a card; these two emails bring them back to it.
 *
 * - `recordSignupTrialCheckout`: every time the trial Checkout opens
 *   (`startSignupTrial`), the account's row in
 *   `kortix.signup_trial_reminders` gets `last_checkout_at = now()`.
 * - `runSignupTrialRemindersTick` (leader job `signup-trial-reminders`):
 *   reminder 1 goes `REMINDER_1_AFTER` after the last Checkout, reminder 2
 *   `REMINDER_2_AFTER` after reminder 1 (and never sooner than an hour after
 *   a Checkout the person reopened). Never more than two. A row older than
 *   `STALE_AFTER` gets nothing: an outage never sends week-old reminders.
 *   Each send re-asks `signupTrialEligible`; a person who can no longer
 *   start the trial (card in, trial off, workspace gone) is closed instead.
 * - `closeSignupTrialRemindersForCard` (the trial's activation webhook):
 *   closes the row with reason `card` and returns how many reminders the
 *   person got before the card, which `subscription_activated` carries as
 *   `reminders_sent`.
 *
 * Measurement (PostHog): `trial_reminder_sent` (API, `step`), the web's
 * `trial_reminder_clicked` (`step`) when the email's button lands, and
 * `subscription_activated` with `reminders_sent` > 0.
 *
 * The button opens `/workspaces/<id>?signup_trial_resume=<account>&trial_reminder=<step>`:
 * the web goes straight on to the trial Checkout (`SignupTrialReturnWatcher`).
 */
import { signupTrialReminders } from '@kortix/db';
import { sql } from 'drizzle-orm';

import { config } from '../../config';
import { actionButton, renderEmail, renderText, S } from '../../lib/email/template';
import { isEmailConfigured, sendEmail } from '../../lib/email/transport';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { escapeHtml } from '../../shared/html';
import { captureProductEvent } from '../../shared/product-analytics';
import { listAccountWorkspaces } from '../../workspaces/store';
import { signupTrialEligible } from './signup-trial-eligibility';
import { SIGNUP_TRIAL } from './tiers';

/** Reminder 1: this long after the Checkout opened without a card. */
export const REMINDER_1_AFTER = '1 hour';
/** Reminder 2: this long after reminder 1. */
export const REMINDER_2_AFTER = '23 hours';
/** No reminder for a Checkout (or a reminder 1) older than this. */
export const STALE_AFTER = '3 days';
/** At most this many emails per tick. */
const BATCH = 50;

/** Replies to a reminder reach this inbox, where a person reads them; the sender stays noreply@. */
export const REMINDER_REPLY_TO = 'hey@kortix.ai';

/**
 * What Kortix does, in the words of the "Outcome loop" proof point
 * (`.agents/skills/kortix-brand/references/verbal/claims.md`), shortened by
 * deletion only.
 */
const WHAT_KORTIX_DOES = 'Hand it an outcome; agents plan the work, run it on their own computers at any hour, and learn from it.';

export const SIGNUP_TRIAL_RESUME_PARAM = 'signup_trial_resume';
export const TRIAL_REMINDER_PARAM = 'trial_reminder';

/**
 * The trial Checkout opened for `accountId`: start (or restart) its reminder
 * clock. Never throws: a failed write costs a reminder, never the Checkout.
 */
export async function recordSignupTrialCheckout(accountId: string, userId: string): Promise<void> {
  try {
    await db
      .insert(signupTrialReminders)
      .values({ accountId, userId, lastCheckoutAt: sql`now()` })
      .onConflictDoUpdate({
        target: signupTrialReminders.accountId,
        set: { userId, lastCheckoutAt: sql`now()` },
      });
  } catch (error) {
    logger.warn('[signup trial reminders] checkout not recorded', { accountId, error: String(error) });
  }
}

/**
 * The trial's card went in: no more reminders. Returns how many the person
 * got before it (0 when none), or null when the Checkout opened before this
 * table existed. Idempotent: a replayed webhook reads the same count.
 */
export async function closeSignupTrialRemindersForCard(accountId: string): Promise<number | null> {
  const rows = (await db.execute(sql`
    UPDATE kortix.signup_trial_reminders
       SET closed_at = COALESCE(closed_at, now()), closed_reason = 'card'
     WHERE account_id = ${accountId}::uuid
     RETURNING reminders_sent
  `)) as unknown as Array<{ reminders_sent: number }>;
  return rows[0] ? Number(rows[0].reminders_sent) : null;
}

type DueRow = { account_id: string; user_id: string; reminders_sent: number; last_reminder_at: string | null };

async function dueReminders(): Promise<DueRow[]> {
  return (await db.execute(sql`
    SELECT account_id, user_id, reminders_sent, last_reminder_at
      FROM kortix.signup_trial_reminders
     WHERE closed_at IS NULL
       AND last_checkout_at <= now() - ${REMINDER_1_AFTER}::interval
       AND (
         (reminders_sent = 0 AND last_checkout_at > now() - ${STALE_AFTER}::interval)
         OR (reminders_sent = 1
             AND last_reminder_at <= now() - ${REMINDER_2_AFTER}::interval
             AND last_reminder_at > now() - ${STALE_AFTER}::interval)
       )
     ORDER BY last_checkout_at
     LIMIT ${BATCH}
  `)) as unknown as DueRow[];
}

async function closeIneligible(accountId: string): Promise<void> {
  await db.execute(sql`
    UPDATE kortix.signup_trial_reminders
       SET closed_at = now(), closed_reason = 'ineligible'
     WHERE account_id = ${accountId}::uuid AND closed_at IS NULL
  `);
}

/** Take reminder `step` for the row; false when another tick took it first. */
async function claimStep(row: DueRow, step: number): Promise<boolean> {
  const claimed = (await db.execute(sql`
    UPDATE kortix.signup_trial_reminders
       SET reminders_sent = ${step}, last_reminder_at = now()
     WHERE account_id = ${row.account_id}::uuid AND reminders_sent = ${row.reminders_sent} AND closed_at IS NULL
     RETURNING account_id
  `)) as unknown as Array<{ account_id: string }>;
  return claimed.length === 1;
}

/** A send that failed gives the step back, so the next tick tries again. */
async function releaseStep(row: DueRow, step: number): Promise<void> {
  await db.execute(sql`
    UPDATE kortix.signup_trial_reminders
       SET reminders_sent = ${row.reminders_sent}, last_reminder_at = ${row.last_reminder_at}::timestamptz
     WHERE account_id = ${row.account_id}::uuid AND reminders_sent = ${step}
  `);
}

async function userEmail(userId: string): Promise<string | null> {
  const [person] = (await db.execute(
    sql`SELECT email FROM auth.users WHERE id = ${userId}::uuid`,
  )) as unknown as Array<{ email: string | null }>;
  return person?.email || null;
}

/** The link the reminder's button opens: the workspace, which goes straight on to the trial Checkout. */
export function signupTrialResumeUrl(workspaceId: string, accountId: string, step: number): string {
  const base = (config.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const url = new URL(`${base}/workspaces/${encodeURIComponent(workspaceId)}`);
  url.searchParams.set(SIGNUP_TRIAL_RESUME_PARAM, accountId);
  url.searchParams.set(TRIAL_REMINDER_PARAM, String(step));
  return url.toString();
}

/** Reminder `step` (1 or 2) for the workspace `workspaceName`, without sending it. */
export function renderSignupTrialReminderEmail(opts: { step: 1 | 2; workspaceName: string; url: string }): {
  subject: string;
  html: string;
  text: string;
} {
  const { days, monthlyUsd } = SIGNUP_TRIAL;
  const credits = Math.round(SIGNUP_TRIAL.creditsUsd * 100).toLocaleString('en-US');
  const title = `Start your ${days}-day free trial`;
  const cta = 'Start free trial';
  // The default name "My workspace" would read as Kortix's own: it becomes
  // "Your workspace". "Acme" reads "Your Acme workspace"; a name that already
  // says workspace ("Sales workspace") stands alone.
  const given = opts.workspaceName.trim();
  const name = /^my workspace$/i.test(given) ? '' : given;
  const subject = !name ? 'Your workspace' : /\bworkspace$/i.test(name) ? name : `Your ${name} workspace`;
  const ready = opts.step === 1 ? `${subject} is set up.` : `${subject} is still set up and waiting.`;
  const terms = `Add a card to start the trial and get ${credits} credits and managed models. No charge today; after ${days} days, $${monthlyUsd} a month until you cancel. Questions? Reply to this email.`;
  const note = opts.step === 1
    ? 'You get this email because you signed up for Kortix and have not started the trial. We send one more reminder, then stop. If you do not want a trial, you can ignore this email.'
    : 'This is the last reminder about your trial. If you do not want a trial, you can ignore this email.';
  const readyHtml = name
    ? escapeHtml(ready).replace(escapeHtml(name), `<span style="${S.strong}">${escapeHtml(name)}</span>`)
    : escapeHtml(ready);
  const body = `
    <p style="${S.p}">${readyHtml} ${escapeHtml(WHAT_KORTIX_DOES)}</p>
    <p style="${S.p}">${escapeHtml(terms)}</p>
    ${actionButton(opts.url, cta)}
    <p style="${S.smallNote}">${escapeHtml(note)}</p>
  `;
  return {
    subject: opts.step === 1 ? `${title} on Kortix` : `Last reminder: ${title.charAt(0).toLowerCase()}${title.slice(1)}`,
    // The inbox list shows this line after the subject.
    html: renderEmail({ title, body, preview: `${ready} No charge today.` }),
    text: renderText({ title, paragraphs: [`${ready} ${WHAT_KORTIX_DOES}`, terms], cta: { url: opts.url, label: cta }, note }),
  };
}

/** One leader tick: send every reminder that is due. */
export async function runSignupTrialRemindersTick(): Promise<{ sent: number; closed: number; failed: number; skipped: number }> {
  const counts = { sent: 0, closed: 0, failed: 0, skipped: 0 };
  if (!config.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED || !config.KORTIX_SIGNUP_TRIAL_ENABLED || !isEmailConfigured()) return counts;
  for (const row of await dueReminders()) {
    const step = Number(row.reminders_sent) + 1;
    if (!(await signupTrialEligible(row.account_id, row.user_id))) {
      await closeIneligible(row.account_id);
      counts.closed += 1;
      continue;
    }
    const [email, workspaces] = await Promise.all([userEmail(row.user_id), listAccountWorkspaces(row.account_id)]);
    const workspace = workspaces[0];
    if (!email || !workspace) {
      await closeIneligible(row.account_id);
      counts.closed += 1;
      continue;
    }
    if (!(await claimStep(row, step))) continue;
    const message = renderSignupTrialReminderEmail({
      step: step as 1 | 2,
      workspaceName: workspace.name,
      url: signupTrialResumeUrl(workspace.workspaceId, row.account_id, step),
    });
    const result = await sendEmail({
      to: [email],
      ...message,
      category: 'signup-trial-reminder',
      replyTo: REMINDER_REPLY_TO,
    }).catch((error) => {
      logger.warn('[signup trial reminders] send threw', { accountId: row.account_id, step, error: String(error) });
      return null;
    });
    // A refused address (a reserved test domain) keeps its step: retrying it
    // every tick would never send. A provider failure gives the step back.
    if (result && !result.ok && result.skipped) {
      counts.skipped += 1;
      continue;
    }
    if (!result || !result.ok) {
      await releaseStep(row, step);
      counts.failed += 1;
      continue;
    }
    counts.sent += 1;
    captureProductEvent({
      userId: row.user_id,
      accountId: row.account_id,
      event: 'trial_reminder_sent',
      dedupeKey: `${row.account_id}:${step}`,
      properties: { step },
    });
  }
  return counts;
}
