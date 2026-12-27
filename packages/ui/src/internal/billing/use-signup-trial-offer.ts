'use client';

import type { AccountState } from '@kortix/sdk';
import { useWorkspace } from '@kortix/sdk/react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';

import { useAccountState } from './use-account-state';

/**
 * The card-backed signup trial this person can still start, for a surface that
 * has no model to run: on this workspace (`href: null`, the billing modal leads
 * with it), or on their first workspace, the only one that can start it
 * (`free_grant`). `href` opens that workspace's trial Checkout
 * (`SignupTrialReturnWatcher` in apps/web). Null when there is no trial, and
 * until the first workspace's state and record are loaded.
 */
export function useSignupTrialOffer(
  state: (Pick<AccountState, 'signup_trial' | 'model_access'> & { credits: Pick<AccountState['credits'], 'free_grant'> }) | null | undefined,
): { href: string | null; line: string } | null {
  const t = useTranslations('sessionUi.modelGate');
  // A plan with Kortix models has nothing to look for on another workspace.
  const firstId =
    !state?.signup_trial && state?.model_access?.requires_provider_key
      ? (state.credits.free_grant?.claimed_workspace_id ?? null)
      : null;
  const { data: firstState } = useAccountState({ accountId: firstId, enabled: !!firstId });
  const { data: first } = useWorkspace(firstId);

  if (state?.signup_trial) {
    return { href: null, line: t('trialHere', { days: state.signup_trial.days }) };
  }
  if (!firstId || !firstState?.signup_trial || !first) return null;
  return {
    href: `${uiRoutes().project(firstId)}?signup_trial_resume=${first.account_id}`,
    line: t('trialElsewhere', { days: firstState.signup_trial.days, workspace: first.name }),
  };
}
