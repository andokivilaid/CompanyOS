import { afterEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';

import { accountStateKeys } from '@kortix/ui/internal/billing/index';
import { BillingAccountProvider } from '@kortix/ui/internal/stores/billing-account-context';
import { useCurrentAccountStore } from '@kortix/ui/internal/stores/current-account-store';
import { useUpgradeDialogStore } from '@kortix/ui/internal/stores/upgrade-dialog-store';
import { TurnErrorDisplay } from '@kortix/ui/session';

/** The account-state fields the card reads. `undefined` = not loaded yet. */
interface Account {
  can_manage_billing?: boolean;
  billing_state?: string;
  subscription?: { can_purchase_credits: boolean };
  auto_topup?: { enabled: boolean; threshold: number; amount: number };
}

/** A billing manager whose plan buys one-off credits (Enterprise, or the grant). */
const ENTITLED: Account = {
  can_manage_billing: true,
  billing_state: 'out_of_credits',
  subscription: { can_purchase_credits: true },
  auto_topup: { enabled: false, threshold: 5, amount: 20 },
};
/** A billing manager on a plan that sells no one-off credits (Credits, a trial). */
const NOT_ENTITLED: Account = {
  can_manage_billing: true,
  billing_state: 'out_of_credits',
  subscription: { can_purchase_credits: false },
};

/** Whose session the card sits in: the workspace shell's billing account, and
 *  the account the user selected (none by default). */
interface Scope {
  workspace?: string;
  selected?: string;
  /** The shell has not resolved its workspace yet. */
  resolving?: boolean;
  /** Account state another surface already cached for the primary account. */
  primary?: Account;
}

function card(
  account: Account | undefined,
  errorText = 'insufficient credits: Balance: $0.00',
  scope: Scope = {},
): ReactElement {
  const client = new QueryClient();
  // The card asks for the account state of the session's workspace, else of
  // the selected account, else of the primary account (a null id).
  const owner = scope.workspace ?? scope.selected ?? null;
  if (scope.primary) client.setQueryData(accountStateKeys.state(null), scope.primary);
  if (account !== undefined) client.setQueryData(accountStateKeys.state(owner), account);
  const banner = <TurnErrorDisplay errorText={errorText} />;
  return (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
        {scope.workspace || scope.resolving ? (
          <BillingAccountProvider accountId={scope.workspace ?? null} resolved={!scope.resolving}>
            {banner}
          </BillingAccountProvider>
        ) : (
          banner
        )}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

const render = (account: Account | undefined, errorText?: string) =>
  renderToStaticMarkup(card(account, errorText));

// KRTX-1720: a member at $0 was offered Buy credits and auto top-up. The API
// answers a member 403, and the billing pane the links open is hidden from them.
describe('the out-of-credits card', () => {
  test('a member is told who can add credits, with no buy or auto top-up action', () => {
    const markup = render({ ...ENTITLED, can_manage_billing: false });
    expect(markup).toContain('Only a workspace owner or admin can add credits');
    expect(markup).not.toContain('Buy credits');
    expect(markup).not.toContain('Enable auto top-up');
    expect(markup).not.toContain('Upgrade plan');
  });

  test('while the account state loads, the card offers no action and asks no owner', () => {
    const markup = render(undefined);
    expect(markup).toContain('You ran out of credits');
    expect(markup).not.toContain('Buy credits');
    expect(markup).not.toContain('Enable auto top-up');
    expect(markup).not.toContain('Upgrade plan');
    expect(markup).not.toContain('Only a workspace owner or admin can add credits');
  });

  // KRTX-5777: auto top-up is a one-off purchase on a timer; the API refuses to
  // enable it on a plan without `can_purchase_credits` (auto-topup.ts).
  test('a manager on a plan without one-off credits is offered the plan, not auto top-up', () => {
    const markup = render(NOT_ENTITLED);
    expect(markup).toContain('Upgrade plan');
    expect(markup).not.toContain('Enable auto top-up');
    expect(markup).not.toContain('Buy credits');
  });

  test('an entitled manager gets Buy credits first and Enable auto top-up second', () => {
    const markup = render(ENTITLED);
    expect(markup).toContain('Buy credits');
    expect(markup).toContain('Enable auto top-up');
    expect(markup.indexOf('Buy credits')).toBeLessThan(markup.indexOf('Enable auto top-up'));
    expect(markup).not.toContain('Upgrade plan');
    expect(markup).not.toContain('Only a workspace owner or admin can add credits');
  });

  test('auto top-up already on: the card does not offer to enable it again', () => {
    const markup = render({ ...ENTITLED, auto_topup: { enabled: true, threshold: 5, amount: 20 } });
    expect(markup).toContain('Buy credits');
    expect(markup).not.toContain('Enable auto top-up');
  });

  // KRTX-5777: both actions were links to the account Billing page.
  test('no action is a link away from the session', () => {
    for (const account of [ENTITLED, NOT_ENTITLED]) {
      expect(render(account)).not.toContain('<a ');
    }
  });

  // An empty wallet blocks every run: red, not the orange of the low-balance nudge.
  test('the exhausted card is red, and says so in words', () => {
    const markup = render(ENTITLED);
    expect(markup).toContain('bg-kortix-red/15');
    expect(markup).not.toContain('bg-kortix-orange/15');
    expect(markup).toContain('You ran out of credits');
  });
});

// The balance is what the account holds, so it reads in credits (1 credit =
// $0.01). The API's message changed from dollars to credits; the card reads both.
describe('the out-of-credits balance', () => {
  test('the credits message reads its balance in credits', () => {
    const markup = render(ENTITLED, 'Insufficient credits. Balance: 1,250 credits, required: 3 credits');
    expect(markup).toContain('Balance 1,250 credits');
  });

  test("an older server's dollar message reads in credits too", () => {
    const markup = render(ENTITLED, 'Payment Required: Insufficient credits. Balance: $-0.06');
    expect(markup).toContain('Balance -6 credits');
    expect(markup).not.toContain('$');
  });

  test('a message without a balance shows the server text', () => {
    const markup = render(ENTITLED, 'Payment Required: out of credits');
    expect(markup).toContain('Payment Required: out of credits');
  });
});

// KRTX-5777: each action opens the billing dialog over the session, with the
// state the account is in, instead of leaving for the Billing page.
describe('the out-of-credits actions', () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
  const win = new Window({ width: 1440, height: 900, url: 'http://localhost/workspaces/w/sessions/s' });
  Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator });

  afterEach(() => {
    useUpgradeDialogStore.setState({ isOpen: false, autoTopup: undefined, trigger: undefined, accountId: undefined });
    useCurrentAccountStore.setState({ selectedAccountId: null });
    document.body.innerHTML = '';
  });

  async function click(account: Account, label: string, scope: Scope = {}) {
    useCurrentAccountStore.setState({ selectedAccountId: scope.selected ?? null });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(card(account, undefined, scope)));
    const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label));
    expect(button).toBeDefined();
    await act(async () => button?.click());
    const state = useUpgradeDialogStore.getState();
    await act(async () => root.unmount());
    return state;
  }

  test('Buy credits opens the top-up dialog for the blocked account', async () => {
    const state = await click(ENTITLED, 'Buy credits');
    expect(state.isOpen).toBe(true);
    expect(state.reason).toBe('insufficient_credits');
    expect(state.billingState).toBe('out_of_credits');
    expect(state.trigger).toBe('turn_error_card');
    expect(state.autoTopup).toBeFalsy();
    expect(win.location.pathname).toBe('/workspaces/w/sessions/s');
  });

  test('Enable auto top-up opens the same dialog with its auto top-up settings open', async () => {
    const state = await click(ENTITLED, 'Enable auto top-up');
    expect(state.isOpen).toBe(true);
    expect(state.trigger).toBe('turn_error_card');
    expect(state.autoTopup).toBe(true);
  });

  test('Upgrade plan opens the dialog that raises the plan', async () => {
    const state = await click(NOT_ENTITLED, 'Upgrade plan');
    expect(state.isOpen).toBe(true);
    expect(state.billingState).toBe('out_of_credits');
    expect(state.autoTopup).toBeFalsy();
  });

  // A session bills the workspace it runs in. The selected account can be
  // none (the primary account) or another workspace; neither is the one that
  // ran out, so the dialog must not open on it.
  test('with no account selected, the dialog opens on the workspace that ran out', async () => {
    const state = await click(ENTITLED, 'Buy credits', { workspace: 'workspace-b' });
    expect(state.isOpen).toBe(true);
    expect(state.accountId).toBe('workspace-b');
  });

  test('with another account selected, the dialog still opens on the workspace that ran out', async () => {
    for (const label of ['Buy credits', 'Enable auto top-up']) {
      const state = await click(ENTITLED, label, { workspace: 'workspace-b', selected: 'workspace-a' });
      expect(state.accountId).toBe('workspace-b');
    }
    const state = await click(NOT_ENTITLED, 'Upgrade plan', { workspace: 'workspace-b', selected: 'workspace-a' });
    expect(state.accountId).toBe('workspace-b');
  });

  // Until the shell knows its workspace, no cached account is the blocked one:
  // not the selected account's, and not the primary account's that another
  // surface already loaded (a disabled query still returns its cached slot).
  test('while the workspace is still resolving, the card offers no action on any cached account', async () => {
    useCurrentAccountStore.setState({ selectedAccountId: 'workspace-a' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const scope = { selected: 'workspace-a', resolving: true, primary: ENTITLED };
    await act(async () => root.render(card(ENTITLED, undefined, scope)));
    const text = host.textContent ?? '';
    const buttons = host.querySelectorAll('button').length;
    await act(async () => root.unmount());
    expect(text).toContain('You ran out of credits');
    expect(buttons).toBe(0);
    expect(text).not.toContain('Only a workspace owner or admin can add credits');
  });

  test('while the workspace is still resolving, the usage-limit card links to no account', () => {
    const markup = renderToStaticMarkup(
      card(undefined, 'Free usage exceeded, subscribe to Go', { resolving: true, primary: ENTITLED }),
    );
    expect(markup).toContain('Free usage exceeded');
    expect(markup).not.toContain('<a ');
  });

  test('outside a workspace, the dialog opens on the selected account', async () => {
    const state = await click(ENTITLED, 'Buy credits', { selected: 'workspace-a' });
    expect(state.accountId).toBe('workspace-a');
  });
});
