import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AccountStateResponse, AppEnv } from '../../types';
import { buildAccountState, buildMinimalAccountState, buildWorkspacelessAccountState } from '../services/account-state';
import { claimedFreeGrantWorkspace } from '../services/free-grant';
import { freeCreditClaimAccount } from '../services/free-credit-claims';
import { signupTrialOffer } from '../services/subscriptions';
import { hasDatabase } from '../../shared/db';
import { config } from '../../config';
import { resolveScopedAccountId } from '../../middleware/resolve-account';
import { authorize } from '../../iam/authorize';
import { actorOf } from '../../iam/actor';
import { ACCOUNT_ACTIONS } from '../../iam/actions';
import { denialReasonMessage } from '../../iam/denial-message';
import { makeOpenApiApp, json, auth } from '../../openapi';
import { isNoWorkspaceError } from '../../shared/no-workspace';
import { OpaqueSchema } from './opaque-schema';

export const accountStateRouter = makeOpenApiApp<AppEnv>();

// Per-caller verdicts, computed per request (NOT inside the cached
// buildAccountState) so one caller's verdict is never served to another.
// `can_manage_billing` (billing.write) is a UI hint only — the billing routes
// enforce the same gate server-side (http-require-billing-write.ts) — so it
// defaults to `true` on a probe error. `billing.read` gates the money fields
// below, so it fails closed.
async function billingVerdicts(
  c: Context<AppEnv>,
  accountId: string,
): Promise<{ read: boolean; write: boolean; readReason?: string }> {
  try {
    const actor = await actorOf(c, accountId);
    const [read, write] = await Promise.all([
      authorize(actor, ACCOUNT_ACTIONS.BILLING_READ),
      authorize(actor, ACCOUNT_ACTIONS.BILLING_WRITE),
    ]);
    return { read: read.allowed, write: write.allowed, ...(read.allowed ? {} : { readReason: read.reason }) };
  } catch {
    return { read: false, write: true, readReason: 'probe_failed' };
  }
}

/**
 * Why the credit amounts are absent, for a caller without `billing.read`. The
 * amount keys stay out of the response (the allowlist below), and `hidden`
 * names the constraint and the remedy, so the absence is never read as zero.
 */
export function hiddenCredits(readReason: string | undefined): {
  hidden: { reason: string; message: string };
} {
  const reason = readReason ?? 'billing_read_required';
  const message =
    denialReasonMessage(ACCOUNT_ACTIONS.BILLING_READ, reason) ??
    'Credit balances need the billing.read permission in this workspace. A workspace owner or admin grants it in Settings → People.';
  return { hidden: { reason, message } };
}

// What a caller without `billing.read` sees: only the fields that gate the
// product (can it run, which plan and entitlements apply). Membership alone
// is not enough to read the subscription, balance, contract or usage: a
// project-bound token, an agent session or a custom role without
// `billing.read` reached them before (pentest 2026-07 finding 1, BOLA).
// An allowlist, so a field added to the state later stays hidden here.
// The credit amounts are absent; `credits.hidden` says why (`hiddenCredits`).
export function gatingView(state: AccountStateResponse, readReason?: string) {
  return {
    model_access: state.model_access,
    billing_state: state.billing_state,
    has_active_subscription: state.has_active_subscription,
    plan: state.plan && { ...state.plan, monthly_usd: null },
    credits: { can_run: state.credits.can_run, ...hiddenCredits(readReason) },
    subscription: { tier_key: state.subscription.tier_key, tier_display_name: state.subscription.tier_display_name },
    tier: { name: state.tier.name, display_name: state.tier.display_name, entitlements: state.tier.entitlements },
    enterprise_license_available: state.enterprise_license_available,
    enterprise_entitled: state.enterprise_entitled,
    enterprise: state.enterprise,
    grace: state.grace,
  };
}

async function viewFor(c: Context<AppEnv>, accountId: string, state: AccountStateResponse): Promise<Record<string, unknown>> {
  const { read, write, readReason } = await billingVerdicts(c, accountId);
  if (!read) return { ...gatingView(state, readReason), can_manage_billing: false };
  const userId = c.get('userId');
  // Per caller: where THIS person's free credits are, read only for a
  // workspace that has none (the line the Plan tab and the modal show).
  // `here`: the person's first workspace, which got no Free credits because
  // the signup trial was on when it was created.
  if (state.credits.free_grant && !state.credits.free_grant.eligible) {
    const here = (await freeCreditClaimAccount(userId).catch(() => null)) === accountId;
    const claimed = here ? null : await claimedFreeGrantWorkspace(userId).catch(() => null);
    state.credits.free_grant = { eligible: false, claimed_workspace_id: claimed, ...(here ? { here: true } : {}) };
  }
  // Per caller: the signup trial this person may start here, for a client to
  // offer instead of a paid plan. Starting it needs billing.write.
  const signupTrial = write && !state.subscription.subscription_id && state.subscription.tier_key === 'free'
    ? await signupTrialOffer(accountId, userId).catch(() => null)
    : null;
  return { ...state, can_manage_billing: write, signup_trial: signupTrial };
}

const AccountStateQuerySchema = z.object({
  account_id: z.string().optional(),
  workspace_id: z.string().optional().openapi({ description: 'The workspace to read (the canonical name of account_id; either id works).' }),
});

async function accountStateFor(c: Context<AppEnv>, minimal: boolean) {
  if (!hasDatabase) throw new Error('Authoritative billing state requires a database');
  let accountId: string;
  try {
    accountId = await resolveScopedAccountId(c, 'query');
  } catch (err) {
    // Only a person's unscoped request may read their legacy identity key.
    if (!isNoWorkspaceError(err) || c.get('authType') !== 'supabase' ||
        c.req.query('account_id') || c.req.query('workspace_id') || c.get('accountId')) throw err;
    return c.json(await buildWorkspacelessAccountState(c.get('userId')), 200);
  }
  const state = await (minimal ? buildMinimalAccountState(accountId) : buildAccountState(accountId));
  if (!config.KORTIX_BILLING_INTERNAL_ENABLED) state.credits.can_run = true;
  return c.json(await viewFor(c, accountId, state), 200);
}

accountStateRouter.openapi(
  createRoute({
    method: 'get',
    path: '/',
    operationId: 'billing.account_state.get',
    'x-kortix-action': ACCOUNT_ACTIONS.BILLING_READ,
    'x-kortix-exposure': 'agent',
    tags: ['billing'],
    summary: 'Authoritative account billing state',
    ...auth,
    request: { query: AccountStateQuerySchema },
    responses: {
      // Opaque account-state payload (credits, tier, subscription, …). Permissive on
      // purpose — the real shape is large and varies by mode (live / minimal / local mock).
      200: json(OpaqueSchema, 'Account billing state'),
    },
  }),
  (c) => accountStateFor(c, false),
);

accountStateRouter.openapi(
  createRoute({
    method: 'get',
    path: '/minimal',
    operationId: 'billing.account_state.minimal.get',
    'x-kortix-action': ACCOUNT_ACTIONS.BILLING_READ,
    'x-kortix-exposure': 'agent',
    tags: ['billing'],
    summary: 'Minimal authoritative account billing state',
    ...auth,
    request: { query: AccountStateQuerySchema },
    responses: {
      200: json(OpaqueSchema, 'Minimal account billing state'),
    },
  }),
  (c) => accountStateFor(c, true),
);
