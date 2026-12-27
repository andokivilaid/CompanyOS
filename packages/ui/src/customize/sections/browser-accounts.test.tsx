import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { configureKortix, type BrowserAccount } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

/**
 * The sign-in browser of the Browser account dialog takes keyboard focus when it opens (KRTX-5969),
 * so typing and native shortcuts reach the site the person signs in to, not the dialog's buttons.
 */

const win = new Window({ url: 'http://localhost' });
const previous = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'getComputedStyle', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'NodeFilter', 'MutationObserver', 'Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? win : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'getComputedStyle' ? win.getComputedStyle.bind(win) : Reflect.get(win, key),
  });
}
const { createRoot } = await import('react-dom/client');
const { BrowserAccountDialog } = await import('./browser-accounts');
type DialogTarget = Parameters<typeof BrowserAccountDialog>[0]['target'];

const LIVE_URL = 'https://live.example.test/sign-in';
const ready = { status: 'ready', live_url: LIVE_URL, expires_at: '2026-12-31T00:00:00.000Z' };
const account: BrowserAccount = {
  connection_id: 'c-synthetic', label: 'Example', owner_type: 'member', owner_id: 'u-synthetic',
  site: { origin: 'https://www.example.com', host: 'www.example.com', start_url: 'https://www.example.com/login' },
  country: 'US',
  settings: { country: 'US', proxy: 'managed', custom_proxy: null, display: 'headful', os: 'auto', locale: null, timezone: null, region: null, idle_minutes: 0, max_minutes: 60 },
  state: 'signed_out', state_reason: null, in_use: null, usage: { seconds: 0, proxy_bytes: 0 },
  last_saved_at: null, last_used_at: null, created_at: '2026-12-13T00:00:00.000Z',
};

let root: Root | undefined;
let client: QueryClient | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  document.body.innerHTML = '';
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  configureKortix({ backendUrl: '', getToken: async () => null });
  void win.happyDOM.close();
});

/** React Query notifies on the next task; the 1 ms retry of a `starting` answer runs in it too. */
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

async function open(target: DialogTarget, answers: unknown[]) {
  configureKortix({
    backendUrl: 'http://backend.test/v1',
    getToken: async () => 'synthetic-token',
    fetch: async () => Response.json(answers.shift()),
  });
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  client = queryClient;
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(
    <QueryClientProvider client={queryClient}>
      <BrowserAccountDialog projectId="p-synthetic" target={target} countries={['US']} canShare={false} onClose={() => {}} />
    </QueryClientProvider>,
  ));
}
const liveFrame = () => document.querySelector('iframe');
/** What holds focus, by name: a DOM node in a failed assertion prints the whole window. */
const focused = () => (liveFrame() && document.activeElement === liveFrame() ? 'live frame' : document.activeElement?.id || document.activeElement?.tagName);

/** The live page finishes loading in the frame. Returns how often focus was passed on to it. */
async function loadFrame() {
  const frame = liveFrame();
  if (!frame) throw new Error('no live frame');
  const focus = mock(() => {});
  Object.defineProperty(frame, 'contentWindow', { configurable: true, value: { focus } });
  await act(async () => void frame.dispatchEvent(new Event('load')));
  return focus.mock.calls.length;
}

test('reconnect: the sign-in browser takes focus once a cold start is ready', async () => {
  await open({ kind: 'reconnect', account }, [{ status: 'starting', retry_after_ms: 1 }, ready]);
  await settle();
  await settle();
  expect(liveFrame()?.src).toBe(LIVE_URL);
  expect(focused()).toBe('live frame');
  // Loading the page drops the frame's own keyboard focus: it is passed on to the loaded page.
  expect(await loadFrame()).toBe(1);
});

test('add: the form keeps focus until Continue, then the sign-in browser takes it', async () => {
  await open({ kind: 'add' }, [{ account, connect: ready }]);
  const site = document.querySelector<HTMLInputElement>('#browser-account-site');
  if (!site) throw new Error('no site field');
  expect(focused()).toBe('browser-account-site');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(site, account.site.start_url);
    site.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => void document.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await settle();
  expect(liveFrame()?.src).toBe(LIVE_URL);
  expect(focused()).toBe('live frame');
  // Loading the page drops the frame's own keyboard focus: it is passed on to the loaded page.
  expect(await loadFrame()).toBe(1);
});
