import type Stripe from 'stripe';
import { captureAccountProductEvent } from '../../iam/account-analytics';
import type { getCreditAccount } from '../repositories/credit-accounts';

type CreditAccount = Awaited<ReturnType<typeof getCreditAccount>>;

/**
 * Whether a subscription that ended ever took a payment. A plan without a
 * trial paid at its start. A trial paid when a period opened at or after its
 * end: `grantPaidPeriod` records that period's start, activation records the
 * trial's own start.
 */
export function subscriptionTookPayment(
  subscription: Pick<Stripe.Subscription, 'trial_end'>,
  account: CreditAccount,
): boolean {
  if (!subscription.trial_end) return true;
  return (account?.lastRenewalPeriodStart ?? 0) >= subscription.trial_end;
}

/**
 * Report `subscription_cancelled`: the account's paid plan ended. Two paths end
 * a plan, and both report it with the subscription id as the dedupe key, so a
 * plan counts once:
 *
 * - Stripe's `customer.subscription.deleted` (a cancel, or the retries of a
 *   declined charge ran out);
 * - the account's deletion (`reason: 'account_closed'`). It cancels the plan
 *   and closes the account before that webhook arrives, and the webhook skips
 *   a closed account.
 *
 * `account` is the credit account as it was before the plan ended. The promise
 * resolves once the event is queued under the account's owner: the deletion
 * awaits it before the account's rows (and its owner) are gone.
 */
export function capturePlanEnded(
  accountId: string,
  subscription: Pick<Stripe.Subscription, 'id' | 'trial_end' | 'metadata'>,
  account: CreditAccount,
  reason?: 'account_closed',
): Promise<void> {
  // A free plan's $0 subscription ends on every upgrade; only a paid plan ending is churn.
  if (!account?.tier || account.tier === 'free') return Promise.resolve();
  return captureAccountProductEvent({
    accountId,
    event: 'subscription_cancelled',
    dedupeKey: subscription.id,
    properties: {
      store: 'stripe',
      previous_tier: account.tier,
      amount_usd: Number(account.planMonthlyUsd ?? 0) || null,
      // A signup trial that ends unpaid is a lost trial, not churn.
      signup_trial: subscription.metadata?.signup_trial === 'true',
      paid: subscriptionTookPayment(subscription, account),
      ...(reason ? { reason } : {}),
    },
  });
}
