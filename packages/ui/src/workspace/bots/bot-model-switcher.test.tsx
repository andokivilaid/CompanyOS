import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { type Bot, configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

/**
 * The model control of the Agent chat, on the real selector and the real save
 * hooks: the SDK's `fetch` is the boundary. My Kortix's model is the
 * workspace's default for it, not a key of a config block. Synthetic values only.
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
// The Bot of My Kortix never names a model: it is read from the workspace's defaults.
const MY_KORTIX = { ...AGENT, bot_id: 'mykortix', builtin: true, model: null };
const REFUSAL = 'Only the agent owner or a person who may edit agents changes it.';

const refused = () => Response.json({ error: REFUSAL, code: 'bot_forbidden' }, { status: 403 });

/** Every write the control sent, as `METHOD path body`. */
const writes: string[] = [];
/** The server's answer to a write. */
let answer: () => Response | Promise<Response>;
let root: Root;
/** The viewer may change the workspace's models. */
let mayWriteModels = true;
/** The permission answer was served. */
let permissionServed = false;
/** The workspace's default for My Kortix, as `GET /model-defaults` serves it. */
let myKortixDefault: string | undefined;

beforeEach(() => {
  mayWriteModels = true;
  permissionServed = false;
  myKortixDefault = undefined;
  answer = refused;
  writes.length = 0;
  toasts.length = 0;
  configureKortix({
    backendUrl: 'http://backend.test/v1',
    getToken: async () => 'synthetic-token',
    onToast: (_level, message) => record(message),
    onError: (error) => record(error instanceof Error ? error.message : String(error)),
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/effective:batch')) {
        permissionServed = true;
        const { probes } = JSON.parse(String(init?.body)) as { probes: Array<{ action: string }> };
        return Response.json({ results: probes.map(({ action }) => ({ action, resource_type: 'project', resource_id: 'p1', allowed: action !== 'project.model.write' || mayWriteModels, reason: 'role' })) });
      }
      if (path.endsWith('/token/validate')) return Response.json({ identity: { user_id: 'user-1' } });
      if (init?.method && init.method !== 'GET') {
        writes.push(`${init.method} ${path} ${String(init.body)}`);
        return answer();
      }
      if (path.endsWith('/agents/ledger/config')) {
        return Response.json({ agent: 'ledger', schema_version: 3, editable: true, default_agent: null, block: {} });
      }
      if (path.endsWith('/model-defaults')) {
        return Response.json({ accountDefault: null, agentDefaults: myKortixDefault ? { mykortix: myKortixDefault } : {}, projectDefault: null, platformDefault: 'synthetic/one', resolvedForCaller: 'synthetic/one', freeTier: false });
      }
      if (/\/(workspaces|projects)\/p1$/.test(path)) return Response.json({ project_id: 'p1', account_id: 'acc-1' });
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
/** Wait for `ready`: an answer can take longer than one settle on a busy machine. */
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await settle();
};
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

test("My Kortix's model opens and saves as the workspace's default for it", async () => {
  answer = () => {
    myKortixDefault = 'synthetic/two';
    return Response.json({ ok: true });
  };
  await draw(MY_KORTIX);
  await until(() => !trigger().disabled);
  expect(trigger().disabled).toBe(false);
  await open();
  await pick('Synthetic Two');
  await until(() => !!document.querySelector('button')?.textContent?.includes('Synthetic Two'));
  expect(writes).toEqual(['PUT /v1/workspaces/p1/model-defaults {"scope":"agent","agentName":"mykortix","model":"synthetic/two"}']);
  expect(toasts).toEqual([]);
  // The control names the saved model once the defaults are read again.
  expect(document.querySelector('button')?.textContent).toContain('Synthetic Two');
});

test('a person who may not change models sees the model of My Kortix and cannot open it', async () => {
  mayWriteModels = false;
  await draw(MY_KORTIX);
  await until(() => permissionServed);
  await settle();
  expect(permissionServed).toBe(true);
  expect(trigger().disabled).toBe(true);
  await open();
  expect(document.body.textContent).not.toContain('Synthetic Two');
  expect(writes).toEqual([]);
});

test('a refused model for My Kortix shows the reason once', async () => {
  answer = () => Response.json({ error: 'Model "synthetic/two" is not available for this account', code: 'model_not_servable' }, { status: 409 });
  await draw(MY_KORTIX);
  await until(() => !trigger().disabled);
  await open();
  await pick('Synthetic Two');
  await until(() => toasts.length > 0);
  expect(toasts).toEqual(['Model "synthetic/two" is not available for this account']);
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
