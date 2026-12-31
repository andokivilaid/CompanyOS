import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

// The Credits tab takes CREDITS and the grant and debit routes take USD. The
// page, the SDK hooks and the request layer are real; `fetch` is the boundary.

const win = new Window({ url: 'http://localhost:13000/admin/accounts' });
const setGlobal = (key: string, value: unknown) =>
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
setGlobal('window', win);
setGlobal('document', win.document);
setGlobal('navigator', win.navigator);
setGlobal('getComputedStyle', win.getComputedStyle.bind(win));
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) setGlobal(key, Reflect.get(win, key));
}
for (const key of ['Event', 'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'FocusEvent']) {
  setGlobal(key, Reflect.get(win, key));
}

mock.module('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {} }),
  usePathname: () => '/admin/accounts',
  useParams: () => ({}),
}));
mock.module('../_components/admin-page-shell', () => ({
  AdminPageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  AdminRefreshButton: () => null,
}));

type Toast = { kind: 'success' | 'error'; message: string; description?: React.ReactNode };
const toasts: Toast[] = [];
const toastModule = await import('@kortix/ui/toast');
mock.module('@kortix/ui/toast', () => ({
  ...toastModule,
  successToast: (message: string, options?: { description?: React.ReactNode }) =>
    toasts.push({ kind: 'success', message, ...options }),
  errorToast: (message: string, options?: { description?: React.ReactNode }) =>
    toasts.push({ kind: 'error', message, ...options }),
}));

configureKortix({
  backendUrl: 'http://api.kortix.test/v1',
  getToken: async () => 'synthetic-token',
});

const { createRoot } = await import('react-dom/client');
const { default: AdminAccountsPage } = await import('./page');

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const account = {
  accountId: ACCOUNT_ID,
  name: 'Personal',
  displayName: 'Synthetic Workspace',
  ownerEmail: 'owner@example.test',
  memberCount: 1,
  balance: '10.00',
  expiringCredits: '0',
  nonExpiringCredits: '10.00',
  dailyCreditsBalance: '0',
  tier: 'free',
  paymentStatus: 'active',
  provider: null,
  planType: null,
  stripeSubscriptionId: null,
  billingCustomerId: null,
  billingCustomerEmail: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

type Write = { path: string; body: unknown };
let writes: Write[] = [];
/** How the next credit write answers: `null` is a 200. */
let refusal: string | null = null;
/** Set to hold the next credit write open until it is called. */
let release: (() => void) | null = null;
let hold = false;

const originalFetch = globalThis.fetch;
const root = createRoot(document.body.appendChild(document.createElement('div')));
let client: QueryClient;

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

function find(selector: string, text?: string): HTMLElement {
  const match = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
    (el) => !text || el.textContent?.trim() === text,
  );
  if (!match) throw new Error(`Missing ${selector} ${text ?? ''}`);
  return match;
}
const button = (text: string) => find('button', text);
const amountField = () => find('input[placeholder="Amount in credits (e.g. 2500)"]');
const amount = () => Reflect.get(amountField(), 'value');
// A boolean: a failed matcher on the node itself prints the whole DOM.
const dialogOpen = () => document.querySelector('[role="alertdialog"]') !== null;

async function click(el: HTMLElement) {
  await act(async () => el.click());
  await settle();
}

async function type(field: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set?.call(
      field,
      value,
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(async () => {
  toasts.length = 0;
  writes = [];
  refusal = null;
  hold = false;
  globalThis.fetch = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (init?.method === 'POST') {
        writes.push({
          path: path.slice(path.indexOf('/admin')),
          body: JSON.parse(String(init.body)),
        });
        if (hold) await new Promise<void>((resolve) => (release = resolve));
        return refusal === null
          ? Response.json({ ok: true })
          : Response.json({ error: refusal, message: refusal }, { status: 400 });
      }
      if (path.endsWith('/accounts')) {
        return Response.json({ accounts: [account], total: 1, page: 1, limit: 50, summary: null });
      }
      return Response.json({ users: [], projects: [], entries: [], subscription: null });
    },
    { preconnect: originalFetch.preconnect },
  );
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AdminAccountsPage />
      </QueryClientProvider>,
    ),
  );
  await settle();
  await click(find('tbody tr'));
});

afterEach(async () => {
  await act(async () => root.render(null));
  client.clear();
  globalThis.fetch = originalFetch;
});

describe('admin credit adjustments', () => {
  test('a grant posts USD, toasts the credits and clears the amount', async () => {
    await type(amountField(), '2500');
    await type(find('input[placeholder="Reason / note"]'), '  goodwill  ');
    await click(find('[role="checkbox"]'));
    await click(button('Grant credits'));

    expect(writes).toEqual([
      {
        path: `/admin/api/accounts/${ACCOUNT_ID}/credits`,
        body: { amount: 25, description: 'goodwill', isExpiring: true },
      },
    ]);
    expect(toasts).toEqual([
      {
        kind: 'success',
        message: 'Credits granted',
        description: '2,500 credits added to Synthetic Workspace',
      },
    ]);
    expect(amount()).toBe('');
  });

  test('a preset fills the amount, and a blank note falls back per adjustment', async () => {
    const note = () => find('input[placeholder="Reason / note"]');
    await click(button('500'));
    expect(amount()).toBe('500');
    await type(note(), '   ');
    await click(button('Grant credits'));
    await type(amountField(), '150');
    await click(button('Debit'));
    await click(find('[role="alertdialog"] button', 'Debit'));

    expect(writes.map((write) => write.body)).toEqual([
      { amount: 5, description: 'Admin credit adjustment', isExpiring: false },
      { amount: 1.5, description: 'Admin debit' },
    ]);
  });

  test('a rejected grant toasts the reason and keeps the amount', async () => {
    refusal = 'Synthetic grant failure';
    await type(amountField(), '2500');
    await click(button('Grant credits'));

    expect(toasts).toEqual([
      {
        kind: 'error',
        message: 'Failed to grant credits',
        description: 'Synthetic grant failure',
      },
    ]);
    expect(amount()).toBe('2500');
  });

  test('a debit waits for the confirm, posts USD without isExpiring, then closes and clears', async () => {
    await type(amountField(), '150');
    await click(button('Debit'));
    expect(writes).toEqual([]);
    expect(find('[role="alertdialog"]').textContent).toContain('Deduct 150 credits');

    hold = true;
    await click(find('[role="alertdialog"] button', 'Debit'));
    // Still in flight: the dialog stays until the write settles.
    expect(dialogOpen()).toBe(true);
    expect(toasts).toEqual([]);
    expect(amount()).toBe('150');
    release?.();
    await settle();

    expect(writes).toEqual([
      {
        path: `/admin/api/accounts/${ACCOUNT_ID}/credits/debit`,
        body: { amount: 1.5, description: 'Reimbursement' },
      },
    ]);
    expect(toasts).toEqual([
      {
        kind: 'success',
        message: 'Credits debited',
        description: '150 credits removed from Synthetic Workspace',
      },
    ]);
    expect(amount()).toBe('');
    expect(dialogOpen()).toBe(false);
  });

  test('a rejected debit toasts the reason, keeps the amount and still closes the dialog', async () => {
    refusal = 'Synthetic debit failure';
    await type(amountField(), '150');
    await click(button('Debit'));
    await click(find('[role="alertdialog"] button', 'Debit'));

    expect(toasts).toEqual([
      {
        kind: 'error',
        message: 'Failed to debit credits',
        description: 'Synthetic debit failure',
      },
    ]);
    expect(amount()).toBe('150');
    expect(dialogOpen()).toBe(false);
  });

  test.each(['', '0', '-5'])('the amount %p can be neither granted nor debited', async (value) => {
    await type(amountField(), '10');
    await type(amountField(), value);
    expect(button('Grant credits').hasAttribute('disabled')).toBe(true);
    expect(button('Debit').hasAttribute('disabled')).toBe(true);
    await click(button('Grant credits'));
    await click(button('Debit'));
    expect(writes).toEqual([]);
    expect(toasts).toEqual([]);
    expect(dialogOpen()).toBe(false);
  });
});
