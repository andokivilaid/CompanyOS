'use client';

import { successToast } from '@kortix/ui/toast';
import { CreditsAddedDialog, useCreditsAddedStore } from '@/features/billing/credits-added-dialog';
import { useAuth } from '@/features/providers/auth-provider';
import { invalidateAccountState } from '@kortix/ui/internal/billing/index';
import { fireConfetti } from '@/lib/confetti';
import { latestProjectPath } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { accountPanelUrl, hubTarget } from '@kortix/ui/internal/stores/account-panel-store';
import { useBillingAccountId } from '@kortix/ui/internal/stores/billing-account-context';
import { syncSubscription } from '@kortix/sdk';
import { invalidateWorkspaceProviderQueries, qk } from '@kortix/sdk/react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef } from 'react';
import { useLocalizedUiCatalog } from '@kortix/ui/i18n';

/**
 * Coming back from Stripe.
 *
 * Stripe returns the browser to a `success_url` carrying a marker param. The
 * webhook has already done the real work server-side; all the client owes the
 * user is a refreshed wallet and an acknowledgement.
 *
 * This used to be two near-identical 25-line effects inlined in the projects
 * LIST page — which is why every checkout return had to land on `/workspaces`,
 * the one place in the product that is deliberately never a destination. The
 * handling is route-independent now (mounted once in the `(app)` layout), so a
 * return can land wherever the user actually belongs.
 */
type BillingReturn = {
  /** Query param Stripe echoes back. */
  param: string;
  /** Value that marks success. Anything else is ignored. */
  value: string;
  /** Re-read whatever the webhook changed. Must be idempotent. May be sync. */
  settle: (queryClient: QueryClient, accountId?: string) => void | Promise<void>;
  title: string;
  description: string;
  /** `dialog`: a receipt with the new balance (the one-time top-up). Default:
   *  confetti and a toast. */
  ack?: 'toast' | 'dialog';
};

const RETURNS = [
  {
    param: 'team_signup',
    value: 'success',
    // syncSubscription pulls the new plan across before the wallet is re-read,
    // so the toast never lands ahead of the state it is announcing.
    settle: async (queryClient, accountId) => {
      await syncSubscription(accountId);
      invalidateAccountState(queryClient, true, true, accountId);
    },
    title: 'Subscription activated',
    description: 'Your plan is active. Credits are ready.',
  },
  {
    // An accepted Enterprise offer (plan-access-notice.tsx). The webhook
    // activates the contract and grants the pool; re-read the account state.
    param: 'enterprise_contract',
    value: 'success',
    settle: (queryClient, accountId) => invalidateAccountState(queryClient, true, true, accountId),
    title: 'Enterprise contract active',
    description: 'Your Enterprise plan is on, and the annual credit pool is in your balance.',
  },
  {
    param: 'credit_purchase',
    value: 'success',
    settle: (queryClient, accountId) => invalidateAccountState(queryClient, true, true, accountId),
    title: 'Credits added',
    description: 'Your top-up landed — compute and the latest AI models are ready to go.',
    ack: 'dialog',
  },
] as const satisfies readonly BillingReturn[];

export const BILLING_RETURNS: readonly BillingReturn[] = RETURNS;

/** The marker params this module owns — a closed set, not an open string. */
type BillingReturnParam = (typeof RETURNS)[number]['param'];

/** For callers that must carry a return across their own redirect. */
export const BILLING_RETURN_PARAMS: readonly string[] = RETURNS.map((r) => r.param);

/**
 * Build the absolute `success_url` to hand Stripe.
 *
 * Producer and consumer live in one file on purpose. When the handling lived in
 * the projects page, "where does a checkout return land" was an implicit
 * consequence of where the effect happened to be mounted, and every producer
 * hardcoded `/workspaces` to match it. Now the destination is a decision, made
 * once, here: reopen Billing for the account that owns the purchase.
 */
export function useBillingReturnUrl(): (param: BillingReturnParam) => string {
  const { user } = useAuth();
  const accountId = useBillingAccountId();
  return useCallback(
    (param: BillingReturnParam) => {
      const path = accountId
        ? accountPanelUrl(latestProjectPath(user?.id), hubTarget(accountId, { tab: 'billing' }))
        : latestProjectPath(user?.id);
      const url = new URL(path, window.location.origin);
      url.searchParams.set(param, 'success');
      return url.toString();
    },
    [user?.id, accountId],
  );
}

/**
 * The Stripe customer portal returns with this marker. Its one plan change is
 * a switch to the $0 Free price, so the return re-syncs the subscription
 * (KRTX-1510): the plan moves without waiting for Stripe's webhook. No toast:
 * most portal visits change a card or an address, not the plan.
 *
 * Its value is the account the portal managed (empty: the caller's own). Never
 * `accountId`: that is the account hub's key, and `AccountHubRouter` would
 * route the return away from the page it came back to.
 */
const PORTAL_RETURN_PARAM = 'billing_portal';

/** The portal's `return_url`: `returnUrl` plus the marker naming the account it manages. */
export function portalReturnUrl(returnUrl: string, accountId: string | undefined): string {
  const url = new URL(returnUrl, window.location.origin);
  url.searchParams.set(PORTAL_RETURN_PARAM, accountId ?? '');
  return url.toString();
}

/** Pull the subscription across, then re-read the account state, failed sync or not. */
export async function settlePortalReturn(queryClient: QueryClient, accountId?: string): Promise<void> {
  try {
    await syncSubscription(accountId);
  } finally {
    invalidateAccountState(queryClient, true, true, accountId);
  }
}

/**
 * Re-read every model list the plan decides.
 *
 * `/model-picker` and `/model-defaults` are filtered by plan on the server: a
 * Free account sees no Kortix model. The page that Stripe returns to fetches
 * them on load, before `syncSubscription` moves the plan. Their 60 s cache then
 * kept "No model" and a disabled Send on screen after the success toast (audit
 * finding F-004). The plan covers every project of the account, so every cached
 * project list goes, not one project's.
 */
export async function refreshModelAvailability(queryClient: QueryClient): Promise<void> {
  const projectIds = new Set<string>();
  for (const query of queryClient.getQueryCache().getAll()) {
    const id = query.queryKey[2];
    if (
      typeof id === 'string' &&
      JSON.stringify(query.queryKey) === JSON.stringify(qk.project.modelPicker(id))
    ) {
      projectIds.add(id);
    }
  }
  // A read still in flight started before the plan moved. Invalidation would
  // reuse it and keep its Free answer: drop it, so the read below is new.
  await Promise.all([
    ...[...projectIds].map((id) => queryClient.cancelQueries({ queryKey: qk.project.modelPicker(id) })),
    queryClient.cancelQueries({ queryKey: ['model-defaults'] }),
  ]);
  // The list, its gateway-provider projection and the runtime provider list.
  for (const id of projectIds) invalidateWorkspaceProviderQueries(queryClient, id);
  await queryClient.invalidateQueries({ queryKey: ['model-defaults'], refetchType: 'all' });
}

/**
 * The API caches each account's plan per process for `BILLING_CACHE_TTL_MS`
 * (30 s, `apps/api/src/billing/services/billing-cache.ts`). A plan write
 * clears it on every replica over LISTEN/NOTIFY (`kortix_billing_bust`). When
 * that channel is down, a replica can serve the Free plan until its entry
 * expires: one more pass after the TTL ends that case too. Keep this above
 * `BILLING_CACHE_TTL_MS`.
 */
const API_BILLING_CACHE_TTL_MS = 31_000;

export function stripParam(param: string) {
  const url = new URL(window.location.href);
  url.searchParams.delete(param);
  window.history.replaceState(null, '', url.toString());
}

/** After a return moved the plan: the model lists, again past the API's plan cache, and the marker. */
function finishReturn(queryClient: QueryClient, param: string) {
  void refreshModelAvailability(queryClient);
  setTimeout(() => void refreshModelAvailability(queryClient), API_BILLING_CACHE_TTL_MS);
  stripParam(param);
}

/**
 * Runs the matching billing return, once, then strips the param so a refresh
 * cannot replay the celebration.
 *
 * Failure is deliberately quiet: the money already moved and the webhook is
 * authoritative, so a failed client refresh is a stale number, not a lost
 * purchase. Invalidate anyway and let the next fetch correct it.
 */
export function useBillingReturn(): void {
  const billingReturns = useLocalizedUiCatalog(BILLING_RETURNS);
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const handled = useRef<string | null>(null);
  const showCreditsAdded = useCreditsAddedStore((store) => store.show);
  // Only an unmount drops the acknowledgement. A per-run `cancelled` flag was
  // set by every effect re-run (React's dev double-invoke, a translator that
  // changed identity), and `handled` then stopped the re-run from trying
  // again, so the receipt or toast never showed.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const match = billingReturns.find((r) => searchParams.get(r.param) === r.value);
    if (!match || handled.current === match.param) return;
    handled.current = match.param;

    const accountId = searchParams.get('accountId') || undefined;
    void (async () => {
      try {
        await match.settle(queryClient, accountId);
        if (!mounted.current) return;
        if (match.ack === 'dialog') {
          showCreditsAdded({ accountId, title: match.title, description: match.description });
        } else {
          fireConfetti();
          successToast(match.title, { description: match.description });
        }
      } catch {
        invalidateAccountState(queryClient, true, true, accountId);
      } finally {
        finishReturn(queryClient, match.param);
      }
    })();
  }, [billingReturns, searchParams, queryClient, showCreditsAdded]);

  const portalHandled = useRef(false);
  useEffect(() => {
    const portalAccountId = searchParams.get(PORTAL_RETURN_PARAM);
    if (portalAccountId === null || portalHandled.current) return;
    portalHandled.current = true;
    void settlePortalReturn(queryClient, portalAccountId || undefined)
      .catch(() => {})
      .finally(() => finishReturn(queryClient, PORTAL_RETURN_PARAM));
  }, [searchParams, queryClient]);
}

/** Mount once, app-wide. Renders only the top-up receipt, when it is open. */
export function BillingReturnWatcher() {
  useBillingReturn();
  return <CreditsAddedDialog />;
}
