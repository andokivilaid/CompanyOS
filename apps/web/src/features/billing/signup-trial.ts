import {
  getAccountState,
  listWorkspaces,
  setWorkspaceOnboardingComplete,
  setupWorkspace,
  startSignupTrial,
  syncSubscription,
} from '@kortix/sdk';

import { saveSignupUseCase } from '@/features/workspace/new/signup-answers';
import { readOnboardingProfile } from '@kortix/ui/workspace/home/workspace-onboarding-steps';

/**
 * The signup trial on the web (KRTX-5516). A person's first workspace is
 * created while they answer the first setup questions, its setup wizard runs,
 * and the wizard's last action is the trial Checkout
 * (`openSignupTrialCheckout`). The workspace opens only once the card is in:
 * the return stamps it onboarded (`readySignupTrialWorkspace`) and opens it,
 * ready for a first prompt. The Checkout returns to the workspace with one of
 * these params, naming the account; `SignupTrialReturnWatcher` handles both.
 */
export const SIGNUP_TRIAL_PARAM = 'signup_trial';
export const SIGNUP_TRIAL_CANCELED_PARAM = 'signup_trial_canceled';
/**
 * `?signup_trial_resume=<account>` opens the trial Checkout: from a surface with
 * no model to run (`useSignupTrialOffer`), or from a reminder email's button
 * (`apps/api/src/billing/services/signup-trial-reminders.ts`), which adds
 * `trial_reminder=<step>`.
 */
export const SIGNUP_TRIAL_RESUME_PARAM = 'signup_trial_resume';
export const TRIAL_REMINDER_PARAM = 'trial_reminder';

export function trialReturnUrls(projectId: string, accountId: string) {
  const url = (param: string) => {
    const target = new URL(`/workspaces/${encodeURIComponent(projectId)}`, window.location.origin);
    target.searchParams.set(param, accountId);
    return target.toString();
  };
  return { successUrl: url(SIGNUP_TRIAL_PARAM), cancelUrl: url(SIGNUP_TRIAL_CANCELED_PARAM) };
}

/**
 * Send the person to the trial Checkout of this workspace. False when the API
 * has no trial for it (the trial is off, or it is not their first workspace).
 */
export async function openSignupTrialCheckout(projectId: string, accountId: string): Promise<boolean> {
  const result = await startSignupTrial({ accountId, ...trialReturnUrls(projectId, accountId) });
  if (result.status !== 'checkout_created') return false;
  window.location.assign(result.checkout_url);
  return true;
}

/**
 * The create is still between its row insert and its seed (the repository
 * or config-volume starter): `metadata.git.seed.reason` is `pending`. The
 * workspace has no manifest yet, and a failed seed deletes the row.
 */
export function workspaceSeedPending(metadata: Record<string, unknown> | null | undefined): boolean {
  const git = metadata?.git;
  if (!git || typeof git !== 'object' || !('seed' in git)) return false;
  const seed = git.seed;
  return Boolean(seed && typeof seed === 'object' && 'reason' in seed && seed.reason === 'pending');
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The account's workspace, ready for a first prompt, after the trial started.
 * The workspace is waited for until its seed is done (`workspaceSeedPending`).
 * One with no repository (`setup_required`: a Checkout opened before
 * 2026-12-14, when the repository came after the card) is set up here, at most
 * `setupTries` times, and takes the use case this browser holds
 * (`saveSignupUseCase`) unless it has one. Then it is stamped onboarded, so it
 * opens on the first chat, not the setup wizard.
 * `firstVisit` says this call stamped it. The server stamps once and names
 * the one call that did (`onboarding_completed_now`), so of two returns at
 * once, or a reopened one, in any tab or browser, one is the first visit.
 * By account, not by the return URL's
 * id: a reload during an older create can hold the account's one workspace
 * under another id. Null when no ready workspace appears in `attempts` reads:
 * the caller offers Try again.
 */
export async function readySignupTrialWorkspace(
  accountId: string,
  { attempts = 40, intervalMs = 1500, setupTries = 3 }: { attempts?: number; intervalMs?: number; setupTries?: number } = {},
): Promise<{ projectId: string; firstVisit: boolean } | null> {
  let setups = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await pause(intervalMs);
    // `includeInactive`: the list answers only active rows by default, and
    // this one is `setup_required` until its repository exists.
    const rows = await listWorkspaces({ includeInactive: true }).catch(() => []);
    const workspace = rows.find((row) => row.account_id === accountId);
    if (!workspace) continue;
    if (workspace.state === 'setup_required') {
      if (setups >= setupTries) return null;
      setups += 1;
      await setupWorkspace(workspace.workspace_id).catch(() => undefined);
      continue;
    }
    if (workspace.state !== 'active' || workspaceSeedPending(workspace.metadata)) continue;
    if (workspace.metadata?.onboarding_completed_at) return { projectId: workspace.project_id, firstVisit: false };
    if (!readOnboardingProfile(workspace).use_case) await saveSignupUseCase(workspace.project_id);
    const stamped = await setWorkspaceOnboardingComplete(workspace.project_id, true);
    return { projectId: workspace.project_id, firstVisit: stamped.onboarding_completed_now === true };
  }
  return null;
}

/** Live trial or paid plan: what the Checkout return waits for before it starts the onboarding chat. */
const STARTED = new Set(['trialing', 'active']);

/**
 * Whether the trial has started on the server. The webhook starts it,
 * usually within seconds of the Checkout return; `syncSubscription` pulls it
 * across sooner when the account already names the subscription. Polls up to
 * `attempts` times, `intervalMs` apart.
 */
export async function waitForTrialStart(
  accountId: string,
  { attempts = 20, intervalMs = 1500 }: { attempts?: number; intervalMs?: number } = {},
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await syncSubscription(accountId).catch(() => undefined);
    const state = await getAccountState({ accountId, skipCache: true }).catch(() => null);
    // An account without a plan reads `active` too; `signup_trial` is there
    // until the trial has started. The card form in our own page comes back
    // before Stripe has told the server, so the status alone is not enough.
    if (state && STARTED.has(state.subscription.status) && !state.signup_trial) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
