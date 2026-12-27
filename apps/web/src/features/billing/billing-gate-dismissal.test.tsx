import type { AccountState } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

const win = new Window({ url: 'http://localhost/workspaces/synthetic-workspace' });
const shims: Record<string, unknown> = {
  window: win,
  document: win.document,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globalThis) || key.endsWith('Event')))
    shims[key] = Reflect.get(win, key);
}
const originals = Object.keys(shims).map((key) => ({
  key,
  descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
}));
for (const [key, value] of Object.entries(shims))
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  win.happyDOM.abort();
});

let routeParams: { id?: string } = {};
mock.module('next/navigation', () => ({
  useParams: () => routeParams,
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
}));
mock.module('@/features/providers/auth-provider', () => ({ useAuth: () => ({ user: null }) }));
mock.module('./use-enterprise-sales', () => ({
  useTalkToSales: () => ({ isPending: false, talk() {} }),
}));
mock.module('./plan-card', () => ({
  PlanChanger: () => <input aria-label="Selected monthly amount" defaultValue="200" />,
}));
mock.module('@kortix/ui/internal/billing/index', () => ({
  useCreatePortalSession: () => ({ isPending: false, mutate() {} }),
  invalidateAccountState() {},
  useAccountState: () => ({}),
  useSignupTrialOffer: () => null,
}));

const { createRoot } = await import('react-dom/client');
const { UpgradePlansModal } = await import('./global-upgrade-modal');
const container = document.createElement('div');
document.body.append(container);
const root = createRoot(container);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let closes = 0;
const free: AccountState = {
  has_active_subscription: false,
  billing_state: 'no_subscription',
  credits: { total: 0, daily: 0, monthly: 0, extra: 0, can_run: false, daily_refresh: null },
  subscription: {
    tier_key: 'free',
    tier_display_name: 'Free',
    status: 'none',
    billing_period: null,
    provider: 'local',
    subscription_id: null,
    current_period_end: null,
    cancel_at_period_end: false,
    is_cancelled: false,
    cancellation_effective_date: null,
    has_scheduled_change: false,
    scheduled_change: null,
    commitment: { has_commitment: false, can_cancel: true },
    can_purchase_credits: false,
  },
  models: [],
  tier: { name: 'free', display_name: 'Free', monthly_credits: 0, can_purchase_credits: false },
};

async function render(props: Partial<React.ComponentProps<typeof UpgradePlansModal>> = {}) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <UpgradePlansModal
          open
          accountState={free}
          reason="insufficient_credits"
          trigger="send_gate"
          onOpenChange={(open) => {
            if (!open) closes++;
          }}
          {...props}
        />
      </QueryClientProvider>,
    ),
  );
}
function button(text: string) {
  const match = Array.from(document.querySelectorAll('button')).find(
    (node) => node.textContent?.trim() === text,
  );
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
}
async function click(text: string) {
  await act(async () => button(text).click());
}
const confirmations = () => document.querySelectorAll('[role="alertdialog"][data-state="open"]');

afterEach(async () => {
  await act(async () => root.render(null));
  queryClient.clear();
  closes = 0;
  routeParams = {};
});

test('gate dismissal confirms once; Continue preserves selection and Leave closes without looping', async () => {
  await render();
  const selection = document.querySelector<HTMLInputElement>(
    '[aria-label="Selected monthly amount"]',
  );
  expect(selection).not.toBeNull();
  if (!selection) throw new Error('Missing amount');
  selection.value = '500';
  await click('Close');
  expect(confirmations()).toHaveLength(1);
  expect(closes).toBe(0);
  await click('Continue subscribing');
  expect(confirmations()).toHaveLength(0);
  expect(document.querySelector('[aria-label="Selected monthly amount"]')).toBe(selection);
  expect(selection.value).toBe('500');
  await click('Close');
  expect(confirmations()).toHaveLength(1);
  const contact = document.querySelector<HTMLAnchorElement>('[role="alertdialog"] a');
  expect(contact?.getAttribute('href')).toBe('/contact');
  expect(contact?.getAttribute('target')).toBe('_blank');
  await click('Leave without subscribing');
  expect(closes).toBe(1);
  expect(confirmations()).toHaveLength(0);
});

for (const trigger of [
  'sidebar_upgrade',
  'sidebar_balance',
  'free_pitch',
  'command_palette',
  undefined,
] as const) {
  test(`voluntary or unknown entry ${trigger} dismisses unchanged`, async () => {
    await render({ trigger });
    await click('Close');
    expect(closes).toBe(1);
    expect(confirmations()).toHaveLength(0);
  });
}

for (const trigger of [
  'session_blocked',
  'session_gate_card',
  'new_session',
  'new_session_refused',
  'api_402',
  'api_error',
  'no_model_toast',
  'model_gate',
  'voice_call',
  'dictation',
  'download',
] as const) {
  test(`unsubscribed gate ${trigger} confirms dismissal`, async () => {
    await render({ trigger });
    await click('Close');
    expect(confirmations()).toHaveLength(1);
    expect(closes).toBe(0);
  });
}

test('live subscriber state overrides an old unsubscribed hint; successful external close never confirms', async () => {
  await render({
    hasSubscription: false,
    accountState: { ...free, has_active_subscription: true },
  });
  await click('Close');
  expect(closes).toBe(1);
  expect(confirmations()).toHaveLength(0);
  await render({ open: false });
  expect(confirmations()).toHaveLength(0);
});

test('external success closes a pending confirmation; reopening starts fresh', async () => {
  await render();
  await click('Close');
  expect(confirmations()).toHaveLength(1);
  await render({ open: false });
  expect(confirmations()).toHaveLength(0);
  await render();
  expect(confirmations()).toHaveLength(0);
});

test('funded Free plans view also confirms gate-only dismissal', async () => {
  await render({
    reason: 'subscription_required',
    accountState: { ...free, credits: { ...free.credits, total: 5, can_run: true } },
  });
  await click('Close');
  expect(confirmations()).toHaveLength(1);
  expect(closes).toBe(0);
});

test('the signup trial gate uses the same exit confirmation', async () => {
  routeParams = { id: 'synthetic-workspace' };
  await render({
    accountId: 'synthetic-account',
    accountState: { ...free, signup_trial: { days: 7, credits: 500, monthly_usd: 50 } },
  });
  expect(document.querySelector('[data-testid="signup-trial-offer"]')).not.toBeNull();
  await click('Close');
  expect(confirmations()).toHaveLength(1);
  await click('Continue subscribing');
  expect(document.querySelector('[data-testid="signup-trial-offer"]')).not.toBeNull();
  expect(closes).toBe(0);
});

test('unknown subscription state does not invent an unsubscribed account', async () => {
  await render({ accountState: undefined, hasSubscription: undefined, billingState: undefined });
  await click('Close');
  expect(confirmations()).toHaveLength(0);
  expect(closes).toBe(1);
});

test('a subscription that becomes active removes an already open exit confirmation', async () => {
  await render();
  await click('Close');
  expect(confirmations()).toHaveLength(1);
  await render({ accountState: { ...free, has_active_subscription: true } });
  expect(confirmations()).toHaveLength(0);
  expect(closes).toBe(0);
});

test('an explicit subscriber hint outranks an old no-subscription reason while loading', async () => {
  await render({ accountState: undefined, hasSubscription: true, billingState: 'no_subscription' });
  await click('Close');
  expect(confirmations()).toHaveLength(0);
  expect(closes).toBe(1);
});

test('Escape returns from the confirmation without closing the subscription flow', async () => {
  await render();
  await click('Close');
  await act(async () =>
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(confirmations()).toHaveLength(0);
  expect(closes).toBe(0);
  await click('Close');
  expect(confirmations()).toHaveLength(1);
});
