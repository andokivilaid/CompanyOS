/**
 * DB suite: the reminder emails of a signup trial Checkout left without a card
 * (2026-12-17). Real schema, real eligibility, real workspace store; only the
 * email transport is a sink. Time moves by rewriting the row's timestamps.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { accounts, creditAccounts, freeCreditClaims, signupTrialReminders } from '@kortix/db';
import { eq, inArray, sql } from 'drizzle-orm';

type Sent = { to: string[]; subject: string; html: string; text: string; category: string; replyTo?: string };
const sent: Sent[] = [];
let failNext = false;
mock.module('../../lib/email/transport', () => ({
  isEmailConfigured: () => true,
  sendEmail: async (msg: Sent) => {
    if (failNext) {
      failNext = false;
      return { ok: false, provider: 'ses', error: 'provider down' };
    }
    sent.push(msg);
    return { ok: true, provider: 'ses', status: 200 };
  },
}));

const { createOwnedAccount } = await import('../../accounts/core/create-account');
const { config } = await import('../../config');
const { db } = await import('../../shared/db');
const { closeSignupTrialRemindersForCard, recordSignupTrialCheckout, renderSignupTrialReminderEmail, runSignupTrialRemindersTick } =
  await import('./signup-trial-reminders');

const mutable = config as { KORTIX_BILLING_INTERNAL_ENABLED: boolean; KORTIX_SIGNUP_TRIAL_ENABLED: boolean; KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED: boolean; FRONTEND_URL: string };
const before = {
  KORTIX_BILLING_INTERNAL_ENABLED: mutable.KORTIX_BILLING_INTERNAL_ENABLED,
  KORTIX_SIGNUP_TRIAL_ENABLED: mutable.KORTIX_SIGNUP_TRIAL_ENABLED,
  KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED: mutable.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED,
  FRONTEND_URL: mutable.FRONTEND_URL,
};
const users: string[] = [];
const created: string[] = [];

/** A new person whose first workspace may start the trial, with its Checkout opened `ago` ago. */
async function leftCheckout(ago: string): Promise<{ userId: string; accountId: string; email: string }> {
  const userId = crypto.randomUUID();
  const email = `trial-reminder-${userId}@example.test`;
  users.push(userId);
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${email})`);
  const account = await createOwnedAccount({ userId, name: 'Acme', email });
  created.push(account.accountId);
  await recordSignupTrialCheckout(account.accountId, userId);
  await db.execute(sql`update kortix.signup_trial_reminders set last_checkout_at = now() - ${ago}::interval where account_id = ${account.accountId}::uuid`);
  return { userId, accountId: account.accountId, email };
}

async function row(accountId: string) {
  const [r] = await db.select().from(signupTrialReminders).where(eq(signupTrialReminders.accountId, accountId));
  return r;
}

async function ageReminder(accountId: string, ago: string) {
  await db.execute(sql`update kortix.signup_trial_reminders set last_reminder_at = now() - ${ago}::interval where account_id = ${accountId}::uuid`);
}

const to = (email: string) => sent.filter((m) => m.to.includes(email));

beforeAll(() => {
  mutable.KORTIX_BILLING_INTERNAL_ENABLED = true;
  mutable.KORTIX_SIGNUP_TRIAL_ENABLED = true;
  mutable.FRONTEND_URL = 'https://kortix.test';
});
beforeEach(() => {
  mutable.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED = true;
  sent.length = 0;
  failNext = false;
});
afterAll(async () => {
  mutable.KORTIX_BILLING_INTERNAL_ENABLED = before.KORTIX_BILLING_INTERNAL_ENABLED;
  mutable.KORTIX_SIGNUP_TRIAL_ENABLED = before.KORTIX_SIGNUP_TRIAL_ENABLED;
  mutable.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED = before.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED;
  mutable.FRONTEND_URL = before.FRONTEND_URL;
  if (created.length) {
    await db.delete(creditAccounts).where(inArray(creditAccounts.accountId, created));
    await db.delete(accounts).where(inArray(accounts.accountId, created));
  }
  if (users.length) await db.delete(freeCreditClaims).where(inArray(freeCreditClaims.userId, users));
});

describe('signup trial reminder emails', () => {
  test('the default sends neither queued step while leaving the signup trial available', async () => {
    expect(before.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED).toBe(false);
    mutable.KORTIX_SIGNUP_TRIAL_REMINDERS_ENABLED = false;
    const first = await leftCheckout('2 hours');
    const second = await leftCheckout('2 days');
    await db.update(signupTrialReminders).set({ remindersSent: 1 })
      .where(eq(signupTrialReminders.accountId, second.accountId));
    await ageReminder(second.accountId, '24 hours');

    const { signupTrialEligible } = await import('./signup-trial-eligibility');
    expect(await signupTrialEligible(first.accountId, first.userId)).toBe(true);
    expect(await runSignupTrialRemindersTick()).toEqual({ sent: 0, closed: 0, failed: 0, skipped: 0 });
    expect(sent).toHaveLength(0);
    expect(await row(first.accountId)).toMatchObject({ remindersSent: 0, lastReminderAt: null, closedAt: null });
    expect(await row(second.accountId)).toMatchObject({ remindersSent: 1, closedAt: null });
  });

  test('a Checkout left an hour ago gets reminder 1, whose button goes back to the trial Checkout; the next tick sends nothing', async () => {
    const fresh = await leftCheckout('10 minutes');
    const left = await leftCheckout('61 minutes');

    await runSignupTrialRemindersTick();

    expect(to(fresh.email)).toHaveLength(0);
    const [mail] = to(left.email);
    expect(mail?.subject).toBe('Start your 7-day free trial on Kortix');
    expect(mail?.category).toBe('signup-trial-reminder');
    expect(mail?.replyTo).toBe('hey@kortix.ai');
    expect(mail?.text).toContain(
      'Your Acme workspace is set up. Hand it an outcome; agents plan the work, run it on their own computers at any hour, and learn from it.',
    );
    expect(mail?.text).toContain(
      '500 credits and managed models. No charge today; after 7 days, $50 a month until you cancel. Questions? Reply to this email.',
    );
    // The inbox list shows the preview line after the subject.
    expect(mail?.html).toContain('Your Acme workspace is set up. No charge today.');
    const [workspace] = (await db.execute(
      sql`select workspace_id from kortix.workspaces where legacy_account_id = ${left.accountId}::uuid`,
    )) as unknown as Array<{ workspace_id: string }>;
    expect(mail?.text).toContain(
      `Start free trial: https://kortix.test/workspaces/${workspace!.workspace_id}?signup_trial_resume=${left.accountId}&trial_reminder=1`,
    );
    // Brand rule 5.5: an email with the logo stays above SpamAssassin's 3,200-byte image-only window.
    expect(mail!.html.length).toBeGreaterThan(3200);
    expect(await row(left.accountId)).toMatchObject({ remindersSent: 1, closedAt: null });

    await runSignupTrialRemindersTick();
    expect(to(left.email)).toHaveLength(1);
  });

  test('reminder 2 goes a day after reminder 1, and nothing after it', async () => {
    const left = await leftCheckout('2 hours');
    await runSignupTrialRemindersTick();
    await ageReminder(left.accountId, '22 hours');
    await runSignupTrialRemindersTick();
    expect(to(left.email)).toHaveLength(1);

    await ageReminder(left.accountId, '24 hours');
    await runSignupTrialRemindersTick();
    const mails = to(left.email);
    expect(mails.map((m) => m.subject)).toEqual(['Start your 7-day free trial on Kortix', 'Last reminder: start your 7-day free trial']);
    expect(mails[1]?.text).toContain('trial_reminder=2');
    expect(mails[1]?.text).toContain('This is the last reminder about your trial.');

    await ageReminder(left.accountId, '5 days');
    await runSignupTrialRemindersTick();
    expect(to(left.email)).toHaveLength(2);
  });

  test('the card stops the reminders and reports how many came before it', async () => {
    const left = await leftCheckout('2 hours');
    await runSignupTrialRemindersTick();

    expect(await closeSignupTrialRemindersForCard(left.accountId)).toBe(1);
    expect(await closeSignupTrialRemindersForCard(left.accountId)).toBe(1);
    expect(await row(left.accountId)).toMatchObject({ remindersSent: 1, closedReason: 'card' });

    await ageReminder(left.accountId, '24 hours');
    await runSignupTrialRemindersTick();
    expect(to(left.email)).toHaveLength(1);
    expect(await closeSignupTrialRemindersForCard(crypto.randomUUID())).toBeNull();
  });

  test('a person who can no longer start the trial is closed, not emailed', async () => {
    const left = await leftCheckout('2 hours');
    await db.update(creditAccounts).set({ stripeSubscriptionId: 'sub_test_reminder' }).where(eq(creditAccounts.accountId, left.accountId));

    await runSignupTrialRemindersTick();

    expect(to(left.email)).toHaveLength(0);
    expect(await row(left.accountId)).toMatchObject({ remindersSent: 0, closedReason: 'ineligible' });
  });

  test('reopening the Checkout restarts the clock, and a Checkout left days ago gets nothing', async () => {
    const reopened = await leftCheckout('2 hours');
    await recordSignupTrialCheckout(reopened.accountId, reopened.userId);
    const stale = await leftCheckout('4 days');

    await runSignupTrialRemindersTick();

    expect(to(reopened.email)).toHaveLength(0);
    expect(to(stale.email)).toHaveLength(0);
  });

  test('the default name reads "Your workspace", and a name that already says workspace is not doubled', () => {
    const render = (workspaceName: string) =>
      renderSignupTrialReminderEmail({ step: 1, workspaceName, url: 'https://kortix.test/w' }).text;
    expect(render('My workspace')).toContain('Your workspace is set up.');
    expect(render('Sales workspace')).toContain('Sales workspace is set up.');
    expect(render('Acme')).toContain('Your Acme workspace is set up.');
    expect(render('  ')).toContain('Your workspace is set up.');
  });

  test('a send the provider refused is tried again on the next tick', async () => {
    const left = await leftCheckout('2 hours');
    failNext = true;
    await runSignupTrialRemindersTick();
    expect(await row(left.accountId)).toMatchObject({ remindersSent: 0, lastReminderAt: null });

    await runSignupTrialRemindersTick();
    expect(to(left.email)).toHaveLength(1);
    expect(await row(left.accountId)).toMatchObject({ remindersSent: 1 });
  });
});
