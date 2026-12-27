import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { type Bot, configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

/**
 * The model control of the Agent chat, on the real selector and the real save
 * hooks: the SDK's `fetch` is the boundary. My Kortix's model belongs to
 * Kortix, so its control only shows the model. Synthetic values only.
 */
const win = new Window({ url: 'http://localhost/workspaces/p1/agent/mykortix', width: 1280, height: 800 });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, HTMLInputElement: win.HTMLInputElement, Element: win.Element,
  Node: win.Node, NodeFilter: win.NodeFilter, DocumentFragment: win.DocumentFragment, Event: win.Event, CustomEvent: win.CustomEvent, MouseEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent, FocusEvent: win.FocusEvent, PointerEvent: win.PointerEvent, localStorage: win.localStorage, CSS: win.CSS,
  getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, IntersectionObserver: win.IntersectionObserver,
});

const PROVIDERS = {
  connected: ['kortix'],
  all: [{
    id: 'kortix', name: 'Kortix', source: 'custom',
    models: {
      'synthetic/one': { name: 'Synthetic One', provider: 'synthetic', variants: { low: {}, high: {} } },
      'synthetic/two': { name: 'Synthetic Two', provider: 'synthetic' },
    },
  }],
};
const sdk = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdk,
  useRuntimeProviders: () => ({ data: PROVIDERS, isLoading: false }),
}));
/** Every toast shown: the control's own, and the app's for a failed request the control did not claim. */
const toasts: string[] = [];
const toast = await import('../../primitives/toast');
const record = (message: string) => void toasts.push(message);
mock.module('../../primitives/toast', () => ({ ...toast, errorToast: record, successToast: record }));

const { createRoot } = await import('react-dom/client');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { BotModelSwitcher } = await import('./bot-model-switcher');

const AGENT = { bot_id: 'ledger', model: 'synthetic/one', access: { use: true, configure: true, share: true } } satisfies Partial<Bot>;
// An admin's My Kortix: `access.configure` is true, and the server still refuses a model.
const MY_KORTIX = { ...AGENT, bot_id: 'mykortix', builtin: true };
const REFUSAL = 'Only the agent owner or a person who may edit agents changes it.';

const refused = () => Response.json({ error: REFUSAL, code: 'bot_forbidden' }, { status: 403 });

/** Every write the control sent, as `METHOD path body`. */
const writes: string[] = [];
/** The server's answer to a write. */
let answer: () => Response | Promise<Response>;
let root: Root;

beforeEach(() => {
  answer = refused;
  writes.length = 0;
  toasts.length = 0;
  configureKortix({
    backendUrl: 'http://backend.test/v1',
    getToken: async () => 'synthetic-token',
    onError: (error) => record(error instanceof Error ? error.message : String(error)),
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method && init.method !== 'GET') {
        writes.push(`${init.method} ${path} ${String(init.body)}`);
        return answer();
      }
      if (path.endsWith('/agents/ledger/config')) {
        return Response.json({ agent: 'ledger', schema_version: 3, editable: true, default_agent: null, block: {} });
      }
      return Response.json({});
    },
  });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});
afterAll(() => configureKortix({ backendUrl: '', getToken: async () => null }));

const settle = () => act(async () => void (await Bun.sleep(5)));
const draw = async (bot: Parameters<typeof BotModelSwitcher>[0]['bot']) => {
  await act(async () =>
    root.render(
      <IntlTestProvider>
        <TestUiHost params={{ id: 'p1' }} viewerId="user-1">
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <TooltipProvider>
              <BotModelSwitcher projectId="p1" bot={bot} />
            </TooltipProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  await settle();
};
const trigger = () => {
  const button = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('Synthetic One'));
  if (!button) throw new Error('The control does not name the model');
  return button;
};
const open = async () => {
  await act(async () => trigger().click());
  await settle();
};
/** Click the option with this text in the open picker. */
const pick = async (label: string) => {
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"], [role="radio"]')].find((node) => node.textContent?.trim().startsWith(label));
  if (!option) throw new Error(`No "${label}" in the picker`);
  await act(async () => option.click());
  await settle();
};

test('My Kortix shows its model to an admin, opens no picker and saves nothing', async () => {
  await draw(MY_KORTIX);
  expect(trigger().disabled).toBe(true);
  await open();
  expect(document.body.textContent).not.toContain('Synthetic Two');
  expect(writes).toEqual([]);
  expect(toasts).toEqual([]);
});

test("another Agent's model still opens and saves", async () => {
  answer = () => Response.json({ ...AGENT, model: 'synthetic/two' });
  await draw(AGENT);
  await open();
  await pick('Synthetic Two');
  expect(writes).toEqual(['PATCH /v1/workspaces/p1/bots/ledger {"model":"synthetic/two"}']);
  expect(toasts).toEqual([]);
});

const SAVES = [['model', 'Synthetic Two'], ['Thinking', 'High']] as const;

test.each(SAVES)('a refused %s save shows the reason once', async (_save, label) => {
  await draw(AGENT);
  await open();
  await pick(label);
  expect(writes).toHaveLength(1);
  expect(toasts).toEqual([REFUSAL]);
});

test.each(SAVES)('a %s save refused after the person left the chat still shows the reason once', async (_save, label) => {
  const refusal = Promise.withResolvers<Response>();
  answer = () => refusal.promise;
  await draw(AGENT);
  await open();
  await pick(label);
  await act(async () => root.render(null));
  expect(toasts).toEqual([]);
  refusal.resolve(refused());
  await settle();
  expect(toasts).toEqual([REFUSAL]);
});

test.each(SAVES)('a %s save that lost its connection shows the general message', async (_save, label) => {
  answer = () => {
    throw new TypeError('Failed to fetch');
  };
  await draw(AGENT);
  await open();
  await pick(label);
  expect(toasts).toEqual(['Could not change the model.']);
});

test('a refusal that gives no reason shows the general message', async () => {
  answer = () => Response.json({ message: '' }, { status: 409 });
  await draw(AGENT);
  await open();
  await pick('High');
  expect(toasts).toEqual(['Could not change the model.']);
});

test('a Thinking save held for a person is a suggestion, not a failure', async () => {
  answer = () =>
    Response.json(
      {
        status: 'held', held: true, change_request: { cr_id: 'cr-3', number: 3, url: 'https://kortix.example.test/review?id=cr:cr-3' },
        reason: { code: 'config_level_insufficient', text: 'Saving this change needs manage.' }, message: 'Nothing was saved yet.',
      },
      { status: 202 },
    );
  await draw(AGENT);
  await open();
  await pick('High');
  expect(writes).toEqual(['PUT /v1/workspaces/p1/agents/ledger/config {"behavior":{"variant":"high"}}']);
  expect(toasts).toEqual(['Sent as a suggestion']);
});
