import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import type { SessionBrowserStatus, ToolCallBlock } from '@kortix/sdk';
import { Window } from 'happy-dom';

/**
 * The take-over card under the agent's `request_human` call (KRTX-5957), with the real SDK
 * browser read over a fake API: the button always opens the Agent browser, asks for control
 * only with the call's own handoff id, and a read from before that id arrived never settles
 * the card.
 */

const saved = new Map<string, PropertyDescriptor | undefined>();
const REQUEST = 'hnd_01JAAAAAAAAAAAAAAAAAAAAAAA';
const COMMAND = `kortix connectors call kortix-browser request_human '{"reason":"Sign in to Example"}'`;
type Call = Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>;
const call = (output?: string): Call => ({
  name: 'bash',
  input: { command: COMMAND },
  status: output === undefined ? 'running' : 'complete',
  ...(output === undefined ? {} : { result: { content: [{ type: 'text', text: output }], exit_code: 0 } }),
}) as Call;
const answered = call(JSON.stringify({ status: 'waiting', request_id: REQUEST }));

const browserWith = (id: string | null): SessionBrowserStatus => ({
  enabled: true,
  browser: {
    kind: 'session', state: 'running', account: null, headful: true, country: null, proxy: 'auto',
    takeover: id ? { active: true, instructions: 'Sign in to Example', expires_at: '2026-12-23T00:30:00.000Z' } : null,
    request: id ? { id, reason: 'Sign in to Example', requested_at: '2026-12-23T00:00:00.000Z', expires_at: '2026-12-23T00:30:00.000Z' } : null,
  },
});
let api: SessionBrowserStatus;
/** While set, a browser read answers what it saw when it started, once this resolves. */
let slow: Promise<void> | null = null;

async function load() {
  const query = await import('@tanstack/react-query');
  return {
    act: (await import('react')).act,
    createRoot: (await import('react-dom/client')).createRoot,
    QueryClient: query.QueryClient,
    QueryClientProvider: query.QueryClientProvider,
    IntlTestProvider: (await import('../../test-utils/intl')).IntlTestProvider,
    TestUiHost: (await import('../../test-utils/ui-host')).TestUiHost,
    messages: (await import('../../i18n')).defaultUiMessages,
    BrowserRequestCard: (await import('./browser-request-card')).BrowserRequestCard,
    SessionConnectRequestsProvider: (await import('./session-connect-card')).SessionConnectRequestsProvider,
    computer: (await import('../../internal/stores/kortix-computer-store')).useKortixComputerStore,
    browser: (await import('../../internal/stores/session-browser-store')).useSessionBrowserStore,
  };
}
let m: Awaited<ReturnType<typeof load>>;
let root: ReturnType<typeof m.createRoot>;
let client: InstanceType<typeof m.QueryClient>;

beforeAll(async () => {
  const win = new Window({ url: 'http://localhost/', width: 1440, height: 900 });
  for (const [key, value] of Object.entries({
    window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage,
    HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, Event: win.Event, MouseEvent: win.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: RequestInfo | URL) => {
      if (!String(input instanceof Request ? input.url : input).endsWith('/browser')) return Response.json({ requests: [] });
      const seen = api;
      await slow;
      return Response.json(seen);
    },
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { configureKortix } = await import('@kortix/sdk');
  configureKortix({ backendUrl: 'http://api.example.test/v1', getToken: async () => 'synthetic' });
  m = await load();
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

beforeEach(() => {
  api = browserWith(null);
  client = new m.QueryClient({ defaultOptions: { queries: { retry: false } } });
  m.browser.getState().setActiveSessionId('ses_panel');
  m.browser.setState({ takeoverRequestBySession: {} });
  m.computer.getState().reset();
  root = m.createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(async () => {
  await m.act(async () => root.unmount());
  client.clear();
  document.body.innerHTML = '';
  m.browser.getState().setActiveSessionId(null);
});

/** Let the fake API answer and React paint it. */
const settle = () => m.act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

async function render(block: Call) {
  await m.act(async () =>
    root.render(
      <m.QueryClientProvider client={client}>
        <m.IntlTestProvider locale="en" messages={m.messages} onError={() => {}}>
          <m.TestUiHost viewerId="synthetic-user">
            <m.SessionConnectRequestsProvider projectId="p-synthetic" sessionId="s-synthetic" busy={false}>
              <m.BrowserRequestCard call={block} />
            </m.SessionConnectRequestsProvider>
          </m.TestUiHost>
        </m.IntlTestProvider>
      </m.QueryClientProvider>,
    ),
  );
  await settle();
}

const card = () => document.querySelector('[data-testid="browser-request-card"]')?.textContent ?? '';
function button() {
  const found = document.querySelector<HTMLButtonElement>('[data-testid="browser-request-take-over"]');
  if (!found) throw new Error(`no button on the card: ${card()}`);
  return found;
}
const click = () => m.act(async () => button().click());
const takeoverAsked = () => m.browser.getState().takeoverRequestBySession['s-synthetic'];

for (const [label, block] of [
  ['still runs', call()],
  ['finished without showing its handoff id', call('waiting\n')],
] as const) {
  test(`a call that ${label}: Open shows the Agent browser at once and asks for no control`, async () => {
    // Even a request the browser already reports is not known to be this call's.
    api = browserWith(REQUEST);
    await render(block);
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe('Open');
    await click();
    expect(m.computer.getState().pendingQuickView).toMatchObject({ view: 'cloud-browser', sessionId: 'ses_panel' });
    expect(takeoverAsked()).toBeUndefined();
  });
}

test('a confirmed handoff: Take over opens the Agent browser and asks for control of that handoff', async () => {
  api = browserWith(REQUEST);
  await render(answered);
  expect(button().textContent).toBe('Take over');
  // The agent's handoff is what the browser reports as a takeover: nobody has control until the click.
  expect(card()).not.toContain('You have control');
  await click();
  expect(m.computer.getState().pendingQuickView).toMatchObject({ view: 'cloud-browser' });
  expect(takeoverAsked()).toBe(REQUEST);
});

test('the id arrives after a read made before the handoff: the card offers Take over, it does not settle', async () => {
  await render(call());
  api = browserWith(REQUEST);
  await render(answered);
  expect(card()).toContain('Your turn');
  expect(button().textContent).toBe('Take over');
});

test('the id arrives while a read from before the handoff is on its way: that read does not settle the card', async () => {
  let land = () => {};
  slow = new Promise((resolve) => (land = resolve));
  await render(call());
  api = browserWith(REQUEST);
  await render(answered);
  slow = null;
  land();
  await settle();
  expect(card()).toContain('Your turn');
  expect(button().textContent).toBe('Take over');
});

test('a handoff that ended settles the card, with nothing left to press', async () => {
  api = browserWith(null);
  await render(answered);
  expect(card()).toContain('Done: back to Kortix');
  expect(document.querySelector('[data-testid="browser-request-take-over"]')).toBeNull();
});
