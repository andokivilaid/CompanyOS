import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { accountStateKeys } from '../../internal/billing';
import { useUpgradeDialogStore } from '../../internal/stores/upgrade-dialog-store';
import { SessionIdsProvider } from '../../providers/session-ids';
import { defaultUiNavigation, UiProvider } from '../../providers/ui-provider';
import { ModelConnectionBar } from './model-connection-gate';
import { useModelConnectionGate } from './use-model-connection-gate';

/**
 * KRTX-6076: the composer's no-model row on a workspace whose owner still has
 * an unused signup trial. The real gate and row, from cached server answers;
 * the router and the network are the boundary.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const PROJECT = '11111111-1111-4111-8111-111111111111';
const FIRST = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const FIRST_ACCOUNT = '44444444-4444-4444-8444-444444444444';
const TRIAL = { days: 7, credits: 500, monthly_usd: 50 };

const push = mock((_href: string) => {});
let view: ReactTestRenderer | undefined;

const state = (trial: typeof TRIAL | null, claimed: string | null = null) => ({
  signup_trial: trial,
  model_access: { managed: false, requires_provider_key: true },
  credits: { free_grant: { eligible: false, claimed_workspace_id: claimed } },
});

function mount(own: ReturnType<typeof state>, first?: ReturnType<typeof state>, node: ReactNode = <ModelConnectionBar show />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(qk.project.summary(PROJECT), { project_id: PROJECT, account_id: ACCOUNT });
  client.setQueryData(accountStateKeys.state(ACCOUNT), own);
  if (first) {
    client.setQueryData(accountStateKeys.state(FIRST), first);
    client.setQueryData(qk.project.workspace(FIRST), { name: 'My workspace', account_id: FIRST_ACCOUNT });
  }
  act(() => {
    view = create(
      <UiProvider navigation={{ ...defaultUiNavigation, useRouter: () => ({ ...defaultUiNavigation.useRouter(), push }) }}>
        <QueryClientProvider client={client}>
          <SessionIdsProvider projectId={PROJECT}>
            {node}
          </SessionIdsProvider>
        </QueryClientProvider>
      </UiProvider>,
    );
  });
  return client;
}

const text = () => JSON.stringify(view?.toJSON());
const click = (label: string) =>
  act(() => view?.root.find((node) => node.type === 'button' && node.children.includes(label)).props.onClick());

beforeEach(() => {
  configureKortix({ backendUrl: 'http://localhost/v1', getToken: async () => null, billingEnabled: true });
  push.mockClear();
  useUpgradeDialogStore.setState(useUpgradeDialogStore.getInitialState(), true);
});
afterEach(() => act(() => view?.unmount()));
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));

test('a further workspace: the row names the first workspace and opens its trial Checkout', () => {
  mount(state(null, FIRST), state(TRIAL));
  expect(text()).toContain('Try Kortix models free for 7 days in My workspace. A card is required.');
  expect(text()).not.toContain('upgrade to the Credits plan');
  click('Start free trial');
  expect(push.mock.calls).toEqual([[`/workspaces/${FIRST}?signup_trial_resume=${FIRST_ACCOUNT}`]]);
  expect(useUpgradeDialogStore.getState().isOpen).toBe(false);
});

test('the first workspace: the row opens the billing modal, which leads with its trial', () => {
  mount(state(TRIAL));
  expect(text()).toContain('Try Kortix models free for 7 days. A card is required.');
  click('Start free trial');
  expect(push).not.toHaveBeenCalled();
  expect(useUpgradeDialogStore.getState().isOpen).toBe(true);
});

test('no trial left: the row still offers the paid plan', () => {
  mount(state(null, FIRST), state(null));
  expect(text()).toContain('No model: upgrade to the Credits plan or add your own provider key.');
  expect(text()).not.toContain('free trial');
  click('Upgrade plan');
  expect(useUpgradeDialogStore.getState().isOpen).toBe(true);
});

test('a caller that only routes to the provider dialog never reads the first workspace', () => {
  function RoutingOnly() {
    useModelConnectionGate();
    return null;
  }
  const reads = (client: QueryClient) => client.getQueryCache().findAll({ predicate: (query) => query.isActive() && JSON.stringify(query.queryKey).includes(FIRST) });
  expect(reads(mount(state(null, FIRST), undefined, <RoutingOnly />))).toEqual([]);
  act(() => view?.unmount());
  expect(reads(mount(state(null, FIRST), state(TRIAL)))).not.toEqual([]);
});
