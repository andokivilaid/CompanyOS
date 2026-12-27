import Stripe from 'stripe';
import { logger } from '../../lib/logger';
import { wallet } from '../wallet';
import { applyStripeSync, isClosedBillingAccount } from './account-write-owner';
import { getCreditAccount } from '../repositories/credit-accounts';
import { upsertCustomer } from '../repositories/customers';
import { allowanceForSubscription, getTier, paidMonthlyUsd, SIGNUP_TRIAL } from './tiers';
import { cancelFreeSubscriptionForUpgrade } from './subscriptions';
import { calculateNextCreditGrant } from './credit-grant-schedule';
import { closeSignupTrialRemindersForCard } from './signup-trial-reminders';
import { AUTO_TOPUP_DEFAULT_AMOUNT, AUTO_TOPUP_DEFAULT_THRESHOLD } from '@kortix/shared';
import { captureAccountProductEvent } from '../../iam/account-analytics';

export function planKeyFromMetadata(
  metadata: Stripe.Metadata | null | undefined,
): string | undefined {
  return metadata?.plan_key || metadata?.tier_key || undefined;
}

/**
 * A signup-trial subscription (`startSignupTrial`) still in its trial: it has
 * paid nothing yet. Stripe ends the trial by billing the plan; the first paid
 * renewal then grants the plan's credits.
 */
export function isSignupTrial(subscription: Stripe.Subscription): boolean {
  return subscription.status === 'trialing' && subscription.metadata?.signup_trial === 'true';
}

/** The model a signup trial starts on. Explicit-only, so the platform never picks it by itself. */
const SIGNUP_TRIAL_DEFAULT_MODEL = 'ergo-1.0';

/**
 * A signup trial starts on `SIGNUP_TRIAL_DEFAULT_MODEL` as the account
 * default, when Platinum serves it. Never replaces a default the account set.
 */
async function seedSignupTrialDefaultModel(accountId: string): Promise<void> {
  // Loaded here, not at the top: every Stripe webhook imports this module,
  // and only a trial activation needs the model layer.
  const [{ getRuntimeManagedModel }, { upsertAccountModelPreference }, { invalidateAccountModelDefaults }] = await Promise.all([
    import('../../llm-gateway/models/managed-models'),
    import('../../repositories/model-preferences'),
    import('../../llm-gateway/resolution/default-model'),
  ]);
  if (!getRuntimeManagedModel(SIGNUP_TRIAL_DEFAULT_MODEL)) return;
  await upsertAccountModelPreference({
    accountId,
    scope: 'account',
    model: SIGNUP_TRIAL_DEFAULT_MODEL,
    onlyIfAbsent: true,
  });
  invalidateAccountModelDefaults(accountId);
}

/**
 * A signup trial's credits: the expiring bucket becomes exactly the trial's
 * allowance (the Free welcome credits do not stack on it), keyed like every
 * activation grant so each path that sees the subscription first grants once.
 */
export async function grantSignupTrial(accountId: string, subscriptionId: string): Promise<void> {
  await wallet.reset({
    accountId,
    amount: SIGNUP_TRIAL.creditsUsd,
    description: `${SIGNUP_TRIAL.days}-day trial: ${Math.round(SIGNUP_TRIAL.creditsUsd * 100)} credits`,
    key: { event: `subscription_activation:${subscriptionId}` },
  });
  await seedSignupTrialDefaultModel(accountId);
}

/**
 * Write the plan, grant the activation credit, and stitch up the customer /
 * previous-subscription side effects for a subscription whose first payment
 * has SETTLED.
 *
 * Two callers reach it, and both must have proven payment first:
 * - `handleSubscriptionCheckout`, when `session.payment_status === 'paid'`.
 * - `handleInvoicePaid` on billing_reason `subscription_create`, when the
 *   subscription status is a paying one.
 *
 * Nothing in here re-checks payment. The gate belongs to the callers, so this
 * function stays a single place that describes what activation IS.
 */
export async function activateSubscriptionForAccount(params: {
  accountId: string;
  subscription: Stripe.Subscription;
  subscriptionId: string;
  tierKey: string;
  commitmentType: string | null;
  previousSubscriptionIdHint: string | null;
  customerId: string | null;
  customerEmail: string | null;
}) {
  const {
    accountId,
    subscription,
    subscriptionId,
    tierKey,
    commitmentType,
    previousSubscriptionIdHint,
    customerId,
    customerEmail,
  } = params;

  const isYearly = commitmentType === 'yearly' || commitmentType === 'yearly_commitment';
  const existingAccount = await getCreditAccount(accountId);
  if (isClosedBillingAccount(existingAccount)) {
    logger.info(`[Webhook] activation skipped: ${accountId} is closed (sub=${subscriptionId})`);
    return;
  }
  // A signup trial activates in its trial: the account keeps `trialing`, so
  // Billing shows the first charge, until the renewal sync writes `active`.
  const status = isSignupTrial(subscription) ? 'trialing' : 'active';
  // Auto top-up turns on when the account moves ONTO this paid subscription.
  // A second activation of the same live subscription (checkout and the first
  // invoice both activate; Stripe redelivers) keeps the customer's own
  // choice: a replay must never turn back on what they turned off. A trial
  // promised no charge, so it never turns auto top-up on.
  const switchesOntoSubscription = status === 'active' &&
    (existingAccount?.stripeSubscriptionId !== subscriptionId || existingAccount?.stripeSubscriptionStatus !== 'active');
  const previousSubscriptionId = previousSubscriptionIdHint
    ?? (
      existingAccount?.tier === 'free' &&
      existingAccount.stripeSubscriptionId &&
      existingAccount.stripeSubscriptionId !== subscriptionId
        ? existingAccount.stripeSubscriptionId
        : null
    );

  // The amount billed is the plan; the grant adds its volume bonus.
  const monthlyUsd = tierKey === 'free' ? 0 : paidMonthlyUsd(subscription, existingAccount);
  const credits = allowanceForSubscription(tierKey, subscription, existingAccount);

  // For monthly plans, set next_credit_grant to the period-end so the
  // renewal loop knows when the next grant is due.
  const nextCreditGrantTs = isYearly
    ? calculateNextCreditGrant(new Date()).toISOString()
    : new Date(subscription.current_period_end * 1000).toISOString();

  await applyStripeSync(
    accountId,
    {
      tier: tierKey,
      planMonthlyUsd: tierKey === 'credits' ? String(monthlyUsd) : null,
      provider: 'stripe',
      stripeSubscriptionId: subscriptionId,
      stripeSubscriptionStatus: status,
      planType: isYearly ? 'yearly' : 'monthly',
      commitmentType: commitmentType === 'yearly_commitment' ? commitmentType : null,
      nextCreditGrant: nextCreditGrantTs,
      lastRenewalPeriodStart: subscription.current_period_start,
      ...(switchesOntoSubscription ? { autoTopupEnabled: true } : {}),
      ...(existingAccount?.autoTopupCustomized || !switchesOntoSubscription ? {} : {
        autoTopupThreshold: String(AUTO_TOPUP_DEFAULT_THRESHOLD),
        autoTopupAmount: String(AUTO_TOPUP_DEFAULT_AMOUNT),
      }),
    },
    { account: existingAccount, reason: 'subscription.activated' },
  );

  // Checkout and the first paid invoice both activate. The keyed grant is the
  // one place that knows which arrived first.
  let firstActivation = true;
  // A trial card stops the reminder emails; how many came before it goes on the event.
  let remindersSent: number | null = null;
  if (isSignupTrial(subscription)) {
    await grantSignupTrial(accountId, subscriptionId);
    remindersSent = await closeSignupTrialRemindersForCard(accountId).catch(() => null);
  } else if (credits > 0) {
    const granted = await wallet.grant({
      accountId,
      amount: credits,
      kind: 'tier_grant',
      description: `${getTier(tierKey).displayName} plan activated: ${Math.round(credits * 100)} credits`,
      expiring: true,
      key: { event: `subscription_activation:${subscriptionId}` },
    });
    firstActivation = !granted.replayed;
  }

  if (customerId) {
    await upsertCustomer({
      accountId,
      id: customerId,
      email: customerEmail,
      provider: 'stripe',
      active: true,
    });
  }

  if (previousSubscriptionId && previousSubscriptionId !== subscriptionId) {
    await cancelFreeSubscriptionForUpgrade(previousSubscriptionId, accountId);
  }

  console.log(`[Webhook] Subscription activated: ${tierKey} $${monthlyUsd}/mo, ${Math.round(credits * 100)} credits for ${accountId} (sub=${subscriptionId})`);

  if (firstActivation) {
    captureAccountProductEvent({
      accountId,
      event: 'subscription_activated',
      dedupeKey: subscriptionId,
      properties: {
        store: 'stripe',
        via: 'stripe_webhook',
        tier: tierKey,
        amount_usd: monthlyUsd,
        billing_period: isYearly ? 'yearly' : 'monthly',
        previous_tier: existingAccount?.tier ?? null,
        signup_trial: isSignupTrial(subscription),
        ...(remindersSent === null ? {} : { reminders_sent: remindersSent }),
      },
    });
  }
}
