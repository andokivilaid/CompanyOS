/**
 * A person's first workspace on the signup trial, with its repository made
 * only after the card is in (KRTX-5516).
 *
 * `POST /v1/workspaces/trial` creates the workspace's account and nothing
 * else: no project, no managed repository. The workspace is `dormant`, which
 * the list hides while it does not pay. The trial Checkout opens for that
 * account. Once the trial starts the account pays, the workspace is
 * `setup_required`, and `POST /v1/workspaces/{id}/setup` provisions its
 * repository and project (project_id = workspace_id). A Checkout left
 * without a card leaves only the hidden account: no repository behind it.
 *
 * The workspace is the person's free-credit claim account (the one account
 * that may start the signup trial). A second call reuses it while it has no
 * project and no payment, whatever name the call sends, so closing the
 * Checkout and starting again never makes a second account.
 */
import { sql } from 'drizzle-orm';
import { createOwnedAccount } from '../accounts/core/create-account';
import { freeCreditClaimAccount } from '../billing/services/free-credit-claims';
import { startSignupTrial } from '../billing/services/subscriptions';
import { config } from '../config';
import { db } from '../shared/db';
import { accountIsPaying, listAccountWorkspaces } from '../workspaces/store';
import { newWorkspaceCallerDenial, newWorkspaceRestriction, type NewWorkspaceCaller } from './new-workspace';
import type { ProvisionResult } from './provision-core';

/** The placeholders the return URLs may carry; the answer has them filled. */
export const TRIAL_WORKSPACE_ID_PLACEHOLDER = '{WORKSPACE_ID}';
export const TRIAL_ACCOUNT_ID_PLACEHOLDER = '{ACCOUNT_ID}';

export type TrialWorkspaceResult =
  | { status: 'checkout_created'; checkout_url: string; workspace_id: string; account_id: string }
  | { status: 'unavailable' };

/** The account a first-workspace trial runs on: reused, created, or none (another path owns this person). */
async function trialAccount(caller: NewWorkspaceCaller, name: string): Promise<{ accountId: string } | { result: ProvisionResult } | null> {
  const claimed = await freeCreditClaimAccount(caller.userId);
  if (claimed) {
    const records = await listAccountWorkspaces(claimed);
    const projectless = records.length === 1 && records[0]!.projectId === null && records[0]!.lifecycle === 'dormant';
    if (!projectless || (await accountIsPaying(claimed))) return null;
    return { accountId: claimed };
  }
  const restricted = await newWorkspaceRestriction(caller.userId);
  if (restricted) return { result: restricted };
  const account = await createOwnedAccount({ userId: caller.userId, name, email: caller.email });
  // Only a claim makes the trial possible: a person who claimed elsewhere in
  // the meantime gets no trial here, and this account stays hidden.
  return (await freeCreditClaimAccount(caller.userId)) === account.accountId ? { accountId: account.accountId } : null;
}

/**
 * Start the first workspace's trial: the account (no repository yet) and its
 * trial Checkout. `unavailable` when the trial is off, or the person's first
 * workspace already has a project or pays: the caller creates a workspace
 * the usual way. A refused caller gets the same 403 as `POST /v1/workspaces`.
 */
export async function startTrialWorkspace(input: {
  caller: NewWorkspaceCaller;
  name: string;
  successUrl: string;
  cancelUrl: string;
  locale?: string;
}): Promise<{ result: ProvisionResult } | TrialWorkspaceResult> {
  const { caller } = input;
  const denial = newWorkspaceCallerDenial(caller);
  if (denial) return { result: denial };
  if (!config.KORTIX_SIGNUP_TRIAL_ENABLED || !caller.email) return { status: 'unavailable' };

  // One person, one first workspace: the same lock `POST /v1/workspaces`
  // takes, so two tabs converge on one account.
  const picked = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`kortix:new-workspace:${caller.userId}`}, 0))`);
    return trialAccount(caller, input.name);
  });
  if (!picked) return { status: 'unavailable' };
  if ('result' in picked) return picked;

  const [record] = await listAccountWorkspaces(picked.accountId);
  if (!record) return { status: 'unavailable' };
  const fill = (url: string) =>
    url.replaceAll(TRIAL_WORKSPACE_ID_PLACEHOLDER, record.workspaceId).replaceAll(TRIAL_ACCOUNT_ID_PLACEHOLDER, picked.accountId);
  const started = await startSignupTrial({
    accountId: picked.accountId,
    userId: caller.userId,
    email: caller.email,
    successUrl: fill(input.successUrl),
    cancelUrl: fill(input.cancelUrl),
    locale: input.locale,
  });
  if (started.status !== 'checkout_created' || !started.checkout_url) return { status: 'unavailable' };
  return { status: 'checkout_created', checkout_url: started.checkout_url, workspace_id: record.workspaceId, account_id: picked.accountId };
}
