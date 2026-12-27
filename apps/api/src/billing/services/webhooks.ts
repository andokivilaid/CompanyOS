import { formatUsdAsCredits } from '@kortix/shared';
import Stripe from 'stripe';
import { logger } from '../../lib/logger';
import { getStripe } from '../../shared/stripe';
import { isWebhookEventProcessed, recordWebhookEvent, withAccountLock } from './webhook-concurrency';
import { config } from '../../config';
import { WebhookError } from '../../errors';
import { applyStripeSync, isClosedBillingAccount } from './account-write-owner';
import { getCreditAccount } from '../repositories/credit-accounts';
import { cancelFreeSubscriptionForUpgrade } from './subscriptions';
import { getCustomerByStripeId } from '../repositories/customers';
import { updatePurchaseStatus, getPurchaseByPaymentIntent } from '../repositories/transactions';
import { allowanceForSubscription, billingPeriodForSubscription, monthlyUsdForSubscription, planForSubscription } from './tiers';
import { grantForPaidProrationInvoice } from './proration-grants';
import { grantPaidPeriod } from './period-grant';
import { wallet } from '../wallet';
import { isPayingSubscriptionStatus } from './billing-state';
import { bindIntegrationPrincipal } from '../../shared/audit-scope';
import { isUuid } from '../../shared/validate';
import { handleChargeRefunded, handleDisputeClosed, handleDisputeCreated } from './refund-clawback';
import { planKeyFromMetadata, activateSubscriptionForAccount, grantSignupTrial, isSignupTrial } from './stripe-checkout-webhooks';
import { captureAccountProductEvent } from '../../iam/account-analytics';
import { capturePlanEnded } from './plan-ended-event';

export async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  const accountId = session.metadata?.account_id;
  if (!accountId) {
    console.warn('[Webhook] checkout.session.completed missing account_id');
    return;
  }

  if (session.mode === 'payment') {
    await handleCreditPurchase(session, accountId);
    return;
  }

  if (session.mode === 'subscription') {
    // Read the subscription BEFORE the lock. The lock pins a pooled connection
    // for its whole body (2 holders per process); a Stripe round trip inside it
    // queues every other webhook during a renewal burst.
    const subscriptionId = typeof session.subscription === 'string'
      ? session.subscription
      : session.subscription?.id;
    const subscription = subscriptionId
      ? await getStripe().subscriptions.retrieve(subscriptionId)
      : null;
    await withAccountLock(accountId, () => handleSubscriptionCheckout(session, accountId, subscription));
  }
}

async function markCreditPurchase(session: Stripe.Checkout.Session, status: 'completed' | 'failed') {
  const completedAt = status === 'completed' ? new Date().toISOString() : undefined;
  const purchaseId = session.metadata?.purchase_id;
  if (purchaseId && isUuid(purchaseId)) {
    await updatePurchaseStatus(purchaseId, status, completedAt);
    return;
  }

  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id;
  if (!paymentIntentId) return;
  const purchase = await getPurchaseByPaymentIntent(paymentIntentId);
  if (purchase) {
    await updatePurchaseStatus(purchase.id, status, completedAt);
  }
}

async function handleCreditPurchase(session: Stripe.Checkout.Session, accountId: string) {
  const amountTotal = (session.amount_total ?? 0) / 100;
  if (amountTotal <= 0) return;

  if (session.payment_status !== 'paid') {
    console.log(
      `[Webhook] Credit purchase for ${accountId} deferred: session ${session.id} payment_status=${session.payment_status ?? 'unknown'}. Waiting for async_payment_succeeded.`,
    );
    return;
  }

  const granted = await wallet.grant({
    accountId,
    amount: amountTotal,
    kind: 'purchase',
    description: `Credit purchase: ${formatUsdAsCredits(amountTotal)} credits ($${amountTotal.toFixed(2)})`,
    expiring: false,
    key: { event: session.id },
  });

  await markCreditPurchase(session, 'completed');

  console.log(`[Webhook] Credit purchase: $${amountTotal} for ${accountId}`);
  // `checkout.session.completed` and `async_payment_succeeded` both land here.
  if (!granted.replayed) {
    captureAccountProductEvent({
      accountId,
      event: 'credits_topped_up',
      dedupeKey: session.id,
      properties: { store: 'stripe', amount_usd: amountTotal },
    });
  }
}

export async function handleCheckoutAsyncPaymentFailed(session: Stripe.Checkout.Session) {
  const accountId = session.metadata?.account_id;
  if (!accountId) return;
  if (session.mode === 'payment') {
    await markCreditPurchase(session, 'failed');
  }
  console.log(
    `[Webhook] Delayed payment failed for ${accountId}: session ${session.id} (mode=${session.mode})`,
  );
}

async function handleSubscriptionCheckout(
  session: Stripe.Checkout.Session,
  accountId: string,
  subscription: Stripe.Subscription | null,
) {
  if (!planKeyFromMetadata(session.metadata)) return;

  const subscriptionId = typeof session.subscription === 'string'
    ? session.subscription
    : session.subscription?.id;
  if (!subscriptionId || !subscription) return;
  const tierKey = planForSubscription(subscription);
  if (!tierKey) return;

  // `subscription` is the live object (read before the lock), not the
  // session's snapshot. A late or retried checkout event for a subscription
  // that ended since must not activate it or point the account at it.
  const account = await getCreditAccount(accountId);
  if (isClosedBillingAccount(account)) {
    logger.info(`[Webhook] checkout.session.completed: skipping closed account ${accountId} (sub=${subscriptionId})`);
    return;
  }
  if (ENDED_SUBSCRIPTION_STATUSES.has(subscription.status)) {
    logger.info(`[Webhook] checkout.session.completed: skipping ended subscription ${subscriptionId} (status=${subscription.status}) for ${accountId}`);
    return;
  }

  // A signup trial's checkout pays nothing (`no_payment_required`): it
  // activates on the trial itself, and the trial's end bills the plan.
  if (session.payment_status !== 'paid' && !isSignupTrial(subscription)) {
    await applyStripeSync(
      accountId,
      {
        stripeSubscriptionId: subscriptionId,
        stripeSubscriptionStatus: subscription.status,
        provider: 'stripe',
      },
      { reason: 'checkout.session.completed:deferred' },
    );
    console.log(
      `[Webhook] Deferred subscription activation for ${accountId} (sub=${subscriptionId}): checkout payment_status=${session.payment_status ?? 'unknown'}, subscription status=${subscription.status}. Waiting for invoice.paid.`,
    );
    return;
  }

  // Paid, but the subscription is not collecting now (past_due, unpaid): the
  // first invoice.paid activates it when it is.
  if (!isPayingSubscriptionStatus(subscription.status)) {
    logger.info(`[Webhook] checkout.session.completed: subscription ${subscriptionId} is ${subscription.status}, not activating ${accountId}`);
    return;
  }

  await activateSubscriptionForAccount({
    accountId,
    subscription,
    subscriptionId,
    tierKey,
    commitmentType: session.metadata?.commitment_type ?? null,
    previousSubscriptionIdHint: session.metadata?.previous_subscription_id ?? null,
    customerId: typeof session.customer === 'string'
      ? session.customer
      : session.customer?.id ?? null,
    customerEmail: session.customer_email ?? null,
  });
}

/**
 * The Enterprise contract an event belongs to, from the metadata the contract
 * put on its Checkout session and subscription (Stripe copies subscription
 * metadata onto each invoice). Null for every other event.
 */
function contractIdOfEvent(event: Stripe.Event): string | null {
  const object = event.data.object as {
    metadata?: Stripe.Metadata | null;
    subscription_details?: { metadata?: Stripe.Metadata | null } | null;
  };
  if (event.type.startsWith('invoice.')) return object.subscription_details?.metadata?.contract_id || null;
  if (event.type.startsWith('checkout.session.') || event.type.startsWith('customer.subscription.')) {
    return object.metadata?.contract_id || null;
  }
  return null;
}

export async function processStripeWebhook(rawBody: string, signature: string) {
  const stripe = getStripe();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, config.STRIPE_WEBHOOK_SECRET);
    bindIntegrationPrincipal('stripe');
  } catch (err) {
    throw new WebhookError(`Signature verification failed: ${(err as Error).message}`);
  }

  if (await isWebhookEventProcessed(event.id)) {
    console.log(`[Webhook] Skipping duplicate ${event.type} (${event.id})`);
    return { received: true, event_type: event.type, deduped: true };
  }

  console.log(`[Webhook] Processing ${event.type} (${event.id})`);

  // An Enterprise contract's events never reach the credits handlers below:
  // they would refuse to write Enterprise (applyStripeSync). The contract
  // module loads only for an event that carries a contract_id.
  if (contractIdOfEvent(event)) {
    const { routeContractEvent } = await import('./enterprise-contracts');
    await routeContractEvent(event);
    await recordWebhookEvent(event.id, event.type);
    return { received: true, event_type: event.type };
  }

  switch (event.type) {
    case 'checkout.session.completed':
      await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
      break;

    case 'checkout.session.async_payment_succeeded':
      await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
      break;

    case 'checkout.session.async_payment_failed':
      await handleCheckoutAsyncPaymentFailed(event.data.object as Stripe.Checkout.Session);
      break;

    case 'payment_intent.succeeded':
    case 'payment_intent.payment_failed': {
      const { settleAutoTopupPaymentIntent } = await import('./auto-topup');
      await settleAutoTopupPaymentIntent(event.data.object as Stripe.PaymentIntent);
      break;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      await handleSubscriptionChange(event.data.object as Stripe.Subscription);
      break;

    case 'customer.subscription.deleted':
      await handleSubscriptionDeleted(event.data.object as Stripe.Subscription);
      break;

    case 'invoice.paid':
      await handleInvoicePaid(event.data.object as Stripe.Invoice);
      break;

    case 'invoice.payment_failed':
      await handleInvoiceFailed(event.data.object as Stripe.Invoice);
      break;

    case 'charge.refunded':
      await handleChargeRefunded(
        event.data.object as Stripe.Charge,
        event.data.previous_attributes as Partial<Stripe.Charge> | undefined,
      );
      break;

    case 'charge.dispute.created':
      await handleDisputeCreated(event.data.object as Stripe.Dispute);
      break;

    case 'charge.dispute.closed':
      await handleDisputeClosed(event.data.object as Stripe.Dispute);
      break;

    default:
      console.log(`[Webhook] Unhandled event type: ${event.type}`);
  }

  await recordWebhookEvent(event.id, event.type);
  return { received: true, event_type: event.type };
}

/** Subscription statuses that never bill again. */
const ENDED_SUBSCRIPTION_STATUSES = new Set(['canceled', 'incomplete_expired']);

async function handleSubscriptionChange(snapshot: Stripe.Subscription) {
  const accountId = await resolveCanonicalStripeAccountId(snapshot.metadata?.account_id, snapshot.customer);
  if (!accountId) {
    console.warn('[Webhook] subscription change: no canonical account_id');
    return;
  }

  // Stripe does not deliver events in order. The event carries the
  // subscription as it was when the event was made; a delayed
  // `updated(past_due)` that lands after `updated(active)` wrote the older
  // state over the newer one. Sync from the subscription as it is NOW, read
  // before the lock (the lock pins a pooled connection), so every event,
  // whatever its order, writes the same current state.
  const subscription = await getStripe().subscriptions.retrieve(snapshot.id);
  await repairStripeSubscriptionAccountMetadata(subscription, accountId);
  await withAccountLock(accountId, () => syncSubscriptionState(accountId, subscription));
}

/**
 * Write the account's plan from the subscription as Stripe holds it. The
 * webhook and the client re-sync (`syncSubscription`, on the portal return)
 * both land here, so either one moves the plan.
 */
export async function syncSubscriptionState(accountId: string, subscription: Stripe.Subscription) {
  const account = await getCreditAccount(accountId);
  if (isClosedBillingAccount(account)) {
    logger.info(`[Webhook] syncSubscriptionState: skipping closed account ${accountId} (sub=${subscription.id})`);
    return;
  }
  const resolvedTier = planForSubscription(subscription);
  if (account?.stripeSubscriptionId && account.stripeSubscriptionId !== subscription.id) {
    const previousSubId = subscription.metadata?.previous_subscription_id;
    const currentTier = account.tier ?? 'free';
    const incomingSubIsLive = subscription.status === 'active' || subscription.status === 'trialing';
    const isFreeUpgrade =
      currentTier === 'free' &&
      resolvedTier === 'credits' &&
      subscription.status === 'active' &&
      previousSubId === account.stripeSubscriptionId;

    const deadStatuses = ['canceled', 'unpaid', 'incomplete_expired'];
    const currentSubIsDead = deadStatuses.includes(account.stripeSubscriptionStatus ?? '')
      || account.paymentStatus === 'cancelling';
    // A legacy machine subscription (`server_type`) never stands in for a plan.
    const isOrphanedPlanRecovery =
      incomingSubIsLive && currentSubIsDead && resolvedTier === 'credits' && !subscription.metadata?.server_type;

    if (isFreeUpgrade) {
      console.log(
        `[Webhook] syncSubscriptionState: detected free→credits upgrade for ${accountId}, cancelling old free sub ${account.stripeSubscriptionId}`,
      );
      await cancelFreeSubscriptionForUpgrade(account.stripeSubscriptionId, accountId);
    } else if (isOrphanedPlanRecovery) {
      console.log(
        `[Webhook] syncSubscriptionState: adopting orphaned-plan subscription ${subscription.id} for ${accountId} (stored sub ${account.stripeSubscriptionId} is dead, status=${account.stripeSubscriptionStatus}, paymentStatus=${account.paymentStatus})`,
      );
    } else {
      console.log(`[Webhook] syncSubscriptionState: skipping stale subscription ${subscription.id} for ${accountId} (current: ${account.stripeSubscriptionId})`);
      return;
    }
  }

  const billingPeriod = billingPeriodForSubscription(subscription);
  const subIsPaying = isPayingSubscriptionStatus(subscription.status);
  const shouldGrantRecoveryCredits =
    !!resolvedTier &&
    subIsPaying &&
    (!account || (!account.stripeSubscriptionId && (!account.tier || account.tier === 'free' || account.tier === 'none')));

  console.log(`[Webhook] syncSubscriptionState: account=${accountId} resolved=${resolvedTier} status=${subscription.status} paying=${subIsPaying}`);

  const updates: Record<string, any> = {
    stripeSubscriptionId: subscription.id,
    stripeSubscriptionStatus: subscription.status,
    billingCycleAnchor: new Date(subscription.billing_cycle_anchor * 1000).toISOString(),
    provider: 'stripe',
    planType: billingPeriod === 'yearly_commitment' ? 'yearly' : billingPeriod,
    commitmentType: billingPeriod === 'yearly_commitment' ? 'yearly_commitment' : null,
    commitmentEndDate: billingPeriod === 'yearly_commitment'
      ? new Date(subscription.current_period_end * 1000).toISOString()
      : null,
  };

  // The amount follows the subscription even before it pays, so the plan page
  // shows what the customer is about to be billed. The tier needs payment.
  // A comped $0 subscription leaves the stored amount alone.
  // A scheduled cut is the exception: Stripe already bills the lower amount,
  // but this period keeps the amount in effect until the renewal applies it.
  const subscriptionUsd = monthlyUsdForSubscription(subscription);
  const cutPending = account?.scheduledMonthlyUsd != null && Number(account.scheduledMonthlyUsd) === subscriptionUsd;
  if (resolvedTier === 'credits' && subscriptionUsd > 0 && !cutPending) {
    updates.planMonthlyUsd = String(subscriptionUsd);
    updates.scheduledMonthlyUsd = null;
    updates.scheduledTierChangeDate = null;
  }
  if (resolvedTier && subIsPaying) {
    updates.tier = resolvedTier;
  }
  // The portal's downgrade switches the item to the $0 Free price: the paid
  // amount and a scheduled cut end with the paid plan.
  if (resolvedTier === 'free' && subIsPaying) {
    updates.planMonthlyUsd = null;
    updates.scheduledMonthlyUsd = null;
    updates.scheduledTierChangeDate = null;
  }

  if (subscription.cancel_at_period_end) {
    updates.paymentStatus = 'cancelling';
  } else if (subscription.status === 'active') {
    updates.paymentStatus = 'active';
  }

  // Every paid key is `credits` now, so "the tier this subscription granted" is
  // "this is the account's own subscription": a different id returned early
  // above as stale.
  const neverPaidTierGrantedByThisSub =
    subscription.status === 'incomplete_expired' &&
    account &&
    account.stripeSubscriptionId === subscription.id &&
    account.tier !== 'enterprise' &&
    account.tier &&
    !['free', 'none'].includes(account.tier);

  if (neverPaidTierGrantedByThisSub) {
    console.log(
      `[Webhook] syncSubscriptionState: revoking never-paid tier '${account!.tier}' for ${accountId} (sub=${subscription.id} is incomplete_expired — first invoice was never paid)`,
    );
    updates.tier = 'free';
    updates.planMonthlyUsd = null;
  }

  await applyStripeSync(accountId, updates, {
    account,
    mode: account ? 'update' : 'upsert',
    reason: 'customer.subscription.sync',
  });

  if (shouldGrantRecoveryCredits && resolvedTier && isSignupTrial(subscription)) {
    await grantSignupTrial(accountId, subscription.id);
  } else if (shouldGrantRecoveryCredits && resolvedTier) {
    const recoveryCredits = allowanceForSubscription(resolvedTier, subscription, account);
    if (recoveryCredits > 0) {
      await wallet.reset({
        accountId,
        amount: recoveryCredits,
        description: `Recovered Stripe subscription: ${Math.round(recoveryCredits * 100)} credits`,
        key: { event: `subscription_activation:${subscription.id}` },
      });
    }
  }
}

async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  const accountId = await resolveCanonicalStripeAccountId(subscription.metadata?.account_id, subscription.customer);
  if (!accountId) return;

  await withAccountLock(accountId, async () => {
    const account = await getCreditAccount(accountId);
    // A closed account is terminal: its own closure cancels its subscriptions,
    // and their `deleted` events must neither revert it to an active free plan
    // nor adopt another subscription onto it.
    if (isClosedBillingAccount(account)) {
      logger.info(`[Webhook] handleSubscriptionDeleted: skipping closed account ${accountId} (sub=${subscription.id})`);
      return;
    }
    if (account?.stripeSubscriptionId && account.stripeSubscriptionId !== subscription.id) {
      console.log(
        `[Webhook] handleSubscriptionDeleted: skipping stale subscription ${subscription.id} for ${accountId} (current: ${account.stripeSubscriptionId})`,
      );
      return;
    }
    const restored = await tryRestoreOtherActiveSubscription(accountId, subscription, account);
    if (restored) return;
    await revertToFree(accountId, subscription.id, account);
    void capturePlanEnded(accountId, subscription, account);
  });
}

async function tryRestoreOtherActiveSubscription(
  accountId: string,
  deletedSubscription: Stripe.Subscription,
  account: Awaited<ReturnType<typeof getCreditAccount>>,
): Promise<boolean> {
  const customerId = typeof deletedSubscription.customer === 'string'
    ? deletedSubscription.customer
    : deletedSubscription.customer?.id;
  if (!customerId) return false;

  // A failed list is not "no other subscription": swallowing it would revert a
  // paying account to free on a transient Stripe error (rate limit, 5xx). Let
  // it throw so the webhook answers 5xx and Stripe redelivers the event.
  const list = await getStripe().subscriptions.list({
    customer: customerId,
    status: 'all',
    limit: 10,
  });
  const otherSubs = list.data.filter(
    (s) => s.id !== deletedSubscription.id && (s.status === 'active' || s.status === 'trialing'),
  );

  if (otherSubs.length === 0) return false;

  const target =
    otherSubs.find((s) => planForSubscription(s) === 'credits' && !s.metadata?.server_type) ?? otherSubs[0];
  const resolvedTier = planForSubscription(target);

  console.log(
    `[Webhook] handleSubscriptionDeleted: restoring ${accountId} to other active subscription ${target.id} (tier=${resolvedTier ?? 'unknown'}) instead of reverting to free`,
  );
  const billingPeriod = billingPeriodForSubscription(target);

  const updates: Record<string, any> = {
    stripeSubscriptionId: target.id,
    stripeSubscriptionStatus: target.status,
    billingCycleAnchor: new Date(target.billing_cycle_anchor * 1000).toISOString(),
    provider: 'stripe',
    planType: billingPeriod === 'yearly_commitment' ? 'yearly' : billingPeriod,
    commitmentType: billingPeriod === 'yearly_commitment' ? 'yearly_commitment' : null,
    commitmentEndDate: billingPeriod === 'yearly_commitment'
      ? new Date(target.current_period_end * 1000).toISOString()
      : null,
    paymentStatus: target.cancel_at_period_end ? 'cancelling' : 'active',
  };
  if (resolvedTier) {
    updates.tier = resolvedTier;
    const targetUsd = monthlyUsdForSubscription(target);
    if (resolvedTier !== 'credits') updates.planMonthlyUsd = null;
    else if (targetUsd > 0) updates.planMonthlyUsd = String(targetUsd);
  }
  await applyStripeSync(accountId, updates, {
    account,
    mode: 'update',
    reason: 'customer.subscription.deleted:restore',
  });
  return true;
}

async function revertToFree(
  accountId: string,
  subscriptionId: string | undefined,
  account: Awaited<ReturnType<typeof getCreditAccount>>,
) {
  void subscriptionId;

  await applyStripeSync(
    accountId,
    {
      tier: 'free',
      planMonthlyUsd: null,
      scheduledMonthlyUsd: null,
      stripeSubscriptionStatus: 'canceled',
      scheduledTierChange: null,
      scheduledTierChangeDate: null,
      scheduledPriceId: null,
      commitmentType: null,
      commitmentEndDate: null,
      paymentStatus: 'active',
    },
    { account, mode: 'update', reason: 'customer.subscription.deleted:revert' },
  );
  console.log(`[Webhook] Reverted to free tier: ${accountId}`);
}

async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const subscriptionId = typeof invoice.subscription === 'string'
    ? invoice.subscription
    : invoice.subscription?.id;
  if (!subscriptionId) return;

  const billingReason = invoice.billing_reason;
  if (
    billingReason !== 'subscription_cycle' &&
    billingReason !== 'subscription_create' &&
    billingReason !== 'subscription_update'
  ) return;

  const stripe = getStripe();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const accountId = await resolveCanonicalStripeAccountId(subscription.metadata?.account_id, subscription.customer);
  if (!accountId) return;

  await repairStripeSubscriptionAccountMetadata(subscription, accountId);

  if (billingReason === 'subscription_create') {
    await activateOnFirstInvoicePaid(accountId, subscription, subscriptionId);
    return;
  }

  if (billingReason === 'subscription_update') {
    const billed = trialConversionLines(invoice, subscription) ?? await annualToMonthlyLines(invoice, subscription);
    if (!billed) await grantForPaidProrationInvoice(accountId, invoice);
    else await grantPaidPeriod(accountId, subscription, invoice, billed[0].period.start,
      billed.map((line) => ({ price: line.price, quantity: line.quantity ?? 1 })));
  } else {
    // The period this renewal OPENS. Stripe dates a subscription_cycle invoice
    // by the period that ended (`period_start` is that period's start, which
    // activation already recorded), so `period_end` is the new period's start.
    // Keying on `period_start` skipped the first renewal after activation.
    await grantPaidPeriod(accountId, subscription, invoice, invoice.period_end);
  }

  const via = trialConversionVia(invoice, subscription);
  if (via) {
    captureAccountProductEvent({
      accountId,
      event: 'trial_converted',
      // One per subscription: a redelivered invoice.paid keeps its uuid.
      dedupeKey: subscription.id,
      properties: {
        store: 'stripe',
        via,
        tier: planForSubscription(subscription) ?? null,
        amount_usd: invoice.amount_paid / 100,
        monthly_usd: monthlyUsdForSubscription(subscription),
        signup_trial: subscription.metadata?.signup_trial === 'true',
      },
    });
  }
}

/**
 * How a paid invoice ended a trial, or null when it did not. `trial_end`: the
 * trial ran out and Stripe billed the first period (a subscription_cycle
 * invoice is dated by the period that ended, so its `period_end` is the
 * trial's end). `plan_pick`: a plan pick ended the trial early (`setPlan`,
 * `trial_end: 'now'`), and the update invoice bills a full period from that
 * moment. Every later invoice opens a period after the trial's end.
 */
function trialConversionVia(
  invoice: Pick<Stripe.Invoice, 'billing_reason' | 'period_end' | 'lines'>,
  subscription: Pick<Stripe.Subscription, 'trial_end'>,
): 'trial_end' | 'plan_pick' | null {
  const trialEnd = subscription.trial_end;
  if (!trialEnd) return null;
  if (invoice.billing_reason === 'subscription_cycle') return invoice.period_end === trialEnd ? 'trial_end' : null;
  if (invoice.billing_reason !== 'subscription_update') return null;
  const opensAtTrialEnd = (invoice.lines?.data ?? []).some((line) =>
    line.type === 'subscription' && !line.proration && line.period.start === trialEnd);
  return opensAtTrialEnd ? 'plan_pick' : null;
}

/**
 * The plan lines an update invoice bills in full because it ended a trial
 * (`setPlan` during a trial: `trial_end: 'now'`), or null. Such a line starts
 * when the trial ended; a $0 update inside a running trial starts before its
 * end, and a mid-period raise bills only proration lines.
 */
function trialConversionLines(invoice: Stripe.Invoice, subscription: Stripe.Subscription): Stripe.InvoiceLineItem[] | null {
  const trialEnd = subscription.trial_end;
  if (!trialEnd) return null;
  const lines = (invoice.lines?.data ?? []).filter((line) => line.type === 'subscription' && !line.proration && line.period.start >= trialEnd);
  return lines.length > 0 ? lines : null;
}

/** A full new month is funded even when unused annual time makes the invoice net negative. */
async function annualToMonthlyLines(invoice: Stripe.Invoice, subscription: Stripe.Subscription): Promise<Stripe.InvoiceLineItem[] | null> {
  if (invoice.status !== 'paid' || subscription.status !== 'active') return null;
  const lines = invoice.lines?.has_more
    ? await getStripe().invoices.listLineItems(invoice.id, { limit: 100 }).autoPagingToArray({ limit: 1000 })
    : invoice.lines?.data ?? [];
  const annualCredit = lines.some((line) => line.type === 'subscription' && line.proration && line.amount < 0 && line.price?.recurring?.interval === 'year');
  if (!annualCredit) return null;
  const monthly = lines.filter((line) => line.type === 'subscription' && !line.proration && line.amount > 0 &&
    line.price?.recurring?.interval === 'month' && (line.price.recurring.interval_count ?? 1) === 1 &&
    line.period.start === subscription.current_period_start && line.period.end === subscription.current_period_end);
  return monthly.length > 0 ? monthly : null;
}

async function activateOnFirstInvoicePaid(
  accountId: string,
  subscription: Stripe.Subscription,
  subscriptionId: string,
) {
  if (!isPayingSubscriptionStatus(subscription.status)) {
    console.log(
      `[Webhook] invoice.paid(subscription_create): skipping activation for ${accountId} (sub=${subscriptionId} status=${subscription.status} is not a paying status)`,
    );
    return;
  }

  const tierKey = planForSubscription(subscription);
  if (!tierKey) {
    console.warn(
      `[Webhook] invoice.paid(subscription_create): no plan for ${accountId} (sub=${subscriptionId} price=${subscription.items.data[0]?.price?.id ?? 'none'})`,
    );
    return;
  }

  await withAccountLock(accountId, () =>
    activateSubscriptionForAccount({
      accountId,
      subscription,
      subscriptionId,
      tierKey,
      commitmentType: subscription.metadata?.commitment_type ?? null,
      previousSubscriptionIdHint: null,
      customerId: typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id ?? null,
      customerEmail: null,
    }),
  );
}

async function handleInvoiceFailed(invoice: Stripe.Invoice) {
  const subscriptionId = typeof invoice.subscription === 'string'
    ? invoice.subscription
    : invoice.subscription?.id;
  if (!subscriptionId) return;

  const stripe = getStripe();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const accountId = await resolveCanonicalStripeAccountId(subscription.metadata?.account_id, subscription.customer);
  if (!accountId) return;

  await repairStripeSubscriptionAccountMetadata(subscription, accountId);

  const isCurrentPlan = await withAccountLock(accountId, async () => {
    const account = await getCreditAccount(accountId);
    if (!account || isClosedBillingAccount(account)) return false;
    // Only the account's current subscription speaks for its plan: a failing
    // legacy machine subscription or an old plan does not mark it past due.
    if (account.stripeSubscriptionId !== subscriptionId) {
      logger.info(`[Webhook] invoice.payment_failed: skipping subscription ${subscriptionId} for ${accountId} (current: ${account.stripeSubscriptionId ?? 'none'})`);
      return false;
    }
    // `subscription` was read now. A failure Stripe already recovered from
    // (a retry paid, the subscription is active again) is a stale event.
    if (isPayingSubscriptionStatus(subscription.status)) {
      logger.info(`[Webhook] invoice.payment_failed: subscription ${subscriptionId} is ${subscription.status} now, ${accountId} stays as it is`);
      return true;
    }
    await applyStripeSync(
      accountId,
      {
        paymentStatus: 'past_due',
        lastPaymentFailure: new Date().toISOString(),
      },
      { account, mode: 'update', reason: 'invoice.payment_failed' },
    );
    console.log(`[Webhook] Payment failed for ${accountId}`);
    return true;
  });
  if (!isCurrentPlan) return;

  // The attempt failed even when a later retry already paid: it still counts.
  const via = trialConversionVia(invoice, subscription);
  captureAccountProductEvent({
    accountId,
    event: 'payment_failed',
    // One per attempt: each Stripe retry raises attempt_count; a redelivered webhook keeps its uuid.
    dedupeKey: `${invoice.id}:${invoice.attempt_count}`,
    properties: {
      store: 'stripe',
      billing_reason: invoice.billing_reason ?? null,
      trial_charge: via !== null,
      via,
      tier: planForSubscription(subscription) ?? null,
      amount_usd: invoice.amount_due / 100,
      monthly_usd: monthlyUsdForSubscription(subscription),
      signup_trial: subscription.metadata?.signup_trial === 'true',
      attempt: invoice.attempt_count,
      will_retry: invoice.next_payment_attempt != null,
      ...(await invoiceDecline(invoice)),
    },
  });
}

/**
 * Why Stripe could not charge an invoice, from its PaymentIntent's last error.
 * `failure_code`: Stripe's code (card_declined, expired_card,
 * authentication_required, …). `decline_code`: the bank's reason
 * (do_not_honor, insufficient_funds, …). Null when Stripe gives none or the
 * read fails: the event still goes out.
 */
async function invoiceDecline(
  invoice: Pick<Stripe.Invoice, 'id' | 'payment_intent'>,
): Promise<{ failure_code: string | null; decline_code: string | null }> {
  const ref = invoice.payment_intent;
  if (!ref) return { failure_code: null, decline_code: null };
  try {
    const intent = typeof ref === 'string' ? await getStripe().paymentIntents.retrieve(ref) : ref;
    const error = intent.last_payment_error;
    return { failure_code: error?.code ?? null, decline_code: error?.decline_code ?? null };
  } catch (error) {
    logger.warn(`[Webhook] invoice.payment_failed: no decline reason for ${invoice.id}: ${error instanceof Error ? error.message : String(error)}`);
    return { failure_code: null, decline_code: null };
  }
}

async function resolveCanonicalStripeAccountId(
  rawAccountId: string | undefined,
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null | undefined,
): Promise<string | null> {
  const customerId = typeof customer === 'string'
    ? customer
    : ('id' in (customer ?? {}) ? (customer as Stripe.Customer | Stripe.DeletedCustomer).id : null);

  if (customerId) {
    const mappedCustomer = await getCustomerByStripeId(customerId);
    if (mappedCustomer?.accountId) {
      return mappedCustomer.accountId;
    }
  }

  return rawAccountId ?? null;
}

async function repairStripeSubscriptionAccountMetadata(subscription: Stripe.Subscription, canonicalAccountId: string) {
  const rawAccountId = subscription.metadata?.account_id;
  if (!rawAccountId || rawAccountId === canonicalAccountId) return;

  try {
    const stripe = getStripe();
    await stripe.subscriptions.update(subscription.id, {
      metadata: {
        ...subscription.metadata,
        account_id: canonicalAccountId,
        legacy_account_id: rawAccountId,
      },
    });
    console.log(`[Webhook] Repaired subscription ${subscription.id} account_id ${rawAccountId} -> ${canonicalAccountId}`);
  } catch (err) {
    console.error(`[Webhook] Failed to repair subscription ${subscription.id} account metadata:`, err);
  }
}

export { processRevenueCatWebhook } from './revenuecat-webhooks';
