import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

// The traffic split of new sandboxes: each provider's share is drawn twice (the
// stat tile and the weight field) from one draft, and Save sends that draft as
// numbers. The page, the SDK hooks and the request layer are real; `fetch` is
// the boundary.

const win = new Window({ url: 'http://localhost:13000/admin/sandboxes' });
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

mock.module('../_components/admin-page-shell', () => ({
  AdminPageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  AdminRefreshButton: () => null,
}));
configureKortix({
  backendUrl: 'http://api.kortix.test/v1',
  getToken: async () => 'synthetic-token',
});

const { createRoot } = await import('react-dom/client');
const { default: AdminSandboxesPage } = await import('./page');

const originalFetch = globalThis.fetch;
const root = createRoot(document.body.appendChild(document.createElement('div')));
let client: QueryClient;
let writes: unknown[] = [];

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 5)));

async function open(weights: Record<string, number>) {
  writes = [];
  const distribution = { allowed: ['daytona', 'platinum'], default: 'platinum', weights };
  globalThis.fetch = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (init?.method === 'PUT') {
        writes.push({
          path: path.slice(path.indexOf('/admin')),
          body: JSON.parse(String(init.body)),
        });
      }
      if (path.endsWith('/provider-distribution')) return Response.json(distribution);
      if (path.endsWith('/provider-fallback')) return Response.json({ enabled: false });
      return Response.json({
        sandboxes: [],
        byProvider: [
          { provider: 'platinum', count: 1200 },
          { provider: 'daytona', count: 7 },
        ],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <AdminSandboxesPage />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

async function weigh(provider: string, value: string) {
  const field = document.getElementById(`weight-${provider}`);
  if (!field) throw new Error(`Missing weight field: ${provider}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set?.call(
      field,
      value,
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function save() {
  const button = Array.from(document.querySelectorAll('button')).find(
    (el) => el.textContent === 'Save distribution',
  );
  if (!button) throw new Error('Missing save button');
  await act(async () => button.click());
  await settle();
}

/** Each provider's share, in page order, as both places that draw it state it. */
const shares = () => ({
  tiles: Array.from(document.querySelectorAll('main *'))
    .filter((el) => el.children.length === 0 && el.textContent?.endsWith('% of new sandboxes'))
    .map((el) => el.textContent),
  fields: Array.from(document.querySelectorAll('input[id^="weight-"]')).map((input) => {
    const bar = input.parentElement?.querySelector<HTMLElement>('[role="presentation"] > div');
    const caption = bar?.parentElement?.nextElementSibling;
    return `${input.id} ${bar?.style.width} ${caption?.textContent}`;
  }),
});

afterEach(async () => {
  await act(async () => root.render(null));
  client.clear();
  globalThis.fetch = originalFetch;
});

describe('sandbox provider distribution', () => {
  test('both views draw the same rounded share, in provider order', async () => {
    await open({ platinum: 2, daytona: 1 });
    expect(shares()).toEqual({
      tiles: ['67% of new sandboxes', '33% of new sandboxes'],
      fields: ['weight-platinum 67% 67% of traffic', 'weight-daytona 33% 33% of traffic'],
    });
    expect(document.querySelector('main')?.textContent).toContain('1,200');
  });

  test('a provider that is not allowed is neither counted nor saved', async () => {
    await open({ platinum: 1, daytona: 1, retired: 98 });
    expect(shares().tiles).toEqual(['50% of new sandboxes', '50% of new sandboxes']);
    await save();
    expect(writes).toEqual([
      { path: '/admin/api/provider-distribution', body: { platinum: 1, daytona: 1 } },
    ]);
  });

  test('an edit redraws every share, and a blank weight counts and saves as 0', async () => {
    await open({ platinum: 1, daytona: 1 });
    await weigh('platinum', '3');
    expect(shares().tiles).toEqual(['75% of new sandboxes', '25% of new sandboxes']);
    await weigh('daytona', '');
    expect(shares()).toEqual({
      tiles: ['100% of new sandboxes', '0% of new sandboxes'],
      fields: ['weight-platinum 100% 100% of traffic', 'weight-daytona 0% 0% of traffic'],
    });
    await save();
    expect(writes).toEqual([
      { path: '/admin/api/provider-distribution', body: { platinum: 3, daytona: 0 } },
    ]);
  });

  test('a zero total draws 0%, and a missing stored weight starts at 0', async () => {
    await open({ platinum: 0 });
    expect(shares().tiles).toEqual(['0% of new sandboxes', '0% of new sandboxes']);
    await save();
    expect(writes).toEqual([
      { path: '/admin/api/provider-distribution', body: { platinum: 0, daytona: 0 } },
    ]);
  });
});
