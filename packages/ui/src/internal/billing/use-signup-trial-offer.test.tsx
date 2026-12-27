import { expect, test } from 'bun:test';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { accountStateKeys } from './use-account-state';
import { useSignupTrialOffer } from './use-signup-trial-offer';

/** A new account with no model: the no-model surfaces name the signup trial it can still start. */
const FIRST = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const TRIAL = { days: 7, credits: 500, monthly_usd: 50 };

const state = (trial: typeof TRIAL | null, claimed: string | null = null, managed = false) => ({
  signup_trial: trial,
  model_access: { managed, requires_provider_key: !managed },
  credits: { free_grant: { eligible: false, claimed_workspace_id: claimed } },
});
type State = ReturnType<typeof state>;

function offer(current: State | undefined, first?: { state?: State; name?: string }) {
  const client = new QueryClient();
  // The caller's primary account: a workspace that names no other one must never read it.
  client.setQueryData(accountStateKeys.state(undefined), state(TRIAL));
  if (first?.state) client.setQueryData(accountStateKeys.state(FIRST), first.state);
  if (first?.name) client.setQueryData(qk.project.workspace(FIRST), { name: first.name, account_id: ACCOUNT });
  const results: ReturnType<typeof useSignupTrialOffer>[] = [];
  function Probe() {
    results.push(useSignupTrialOffer(current));
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );
  return results[0];
}

test('a workspace that can start the trial offers it in place', () => {
  expect(offer(state(TRIAL))).toEqual({
    href: null,
    line: 'Try Kortix models free for 7 days. A card is required.',
  });
});

test('a further workspace names the first workspace, where the trial starts', () => {
  expect(offer(state(null, FIRST), { state: state(TRIAL), name: 'My workspace' })).toEqual({
    href: `/workspaces/${FIRST}?signup_trial_resume=${ACCOUNT}`,
    line: 'Try Kortix models free for 7 days in My workspace. A card is required.',
  });
});

test('a workspace whose plan has Kortix models is not sent to another workspace for a trial', () => {
  expect(offer(state(null, FIRST, true), { state: state(TRIAL), name: 'My workspace' })).toBeNull();
});

test('no trial to start offers nothing', () => {
  expect(offer(undefined)).toBeNull();
  expect(offer(state(null))).toBeNull();
  // Used in the first workspace, or that workspace is not loaded yet.
  expect(offer(state(null, FIRST), { state: state(null), name: 'My workspace' })).toBeNull();
  expect(offer(state(null, FIRST), { state: state(TRIAL) })).toBeNull();
  expect(offer(state(null, FIRST), { name: 'My workspace' })).toBeNull();
});
