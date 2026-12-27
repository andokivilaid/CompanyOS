import { config } from '../../config';
import { getCreditAccount } from '../repositories/credit-accounts';
import { freeCreditClaimAccount } from './free-credit-claims';

/**
 * Whether `accountId` may start the signup trial: the trial is on, it is the
 * workspace that holds `userId`'s free credits (`free_credit_claims`, so once
 * per person), and it is on Free with no subscription ever (a cancelled trial
 * leaves its subscription id, so it never trials twice). The Checkout
 * (`startSignupTrial`) and its reminder emails (`signup-trial-reminders.ts`)
 * ask the same question.
 */
export async function signupTrialEligible(accountId: string, userId: string): Promise<boolean> {
  if (!config.KORTIX_SIGNUP_TRIAL_ENABLED) return false;
  const [account, claimed] = await Promise.all([getCreditAccount(accountId), freeCreditClaimAccount(userId)]);
  return claimed === accountId && account?.tier === 'free' && !account.stripeSubscriptionId;
}
