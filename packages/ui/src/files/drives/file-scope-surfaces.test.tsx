import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * Your files (flag `path_access`, Drive-style Access Plan A6.7, AD84): the
 * Files row of the session settings menu and the agent page's Your sessions
 * section. The row's choices show the value they are given and report a
 * choice; the section renders and reads nothing with the flag off, and with
 * it on saves a choice with one PUT. Synthetic data only.
 */

const browser = new Window({ url: 'http://localhost/workspaces/p1' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator, localStorage: browser.localStorage,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node, Event: browser.Event,
  CustomEvent: browser.CustomEvent, KeyboardEvent: browser.KeyboardEvent, PointerEvent: browser.PointerEvent,
  MouseEvent: browser.MouseEvent, getComputedStyle: browser.getComputedStyle.bind(browser),
  MutationObserver: browser.MutationObserver, ResizeObserver: browser.ResizeObserver,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

/** Every request the surfaces send: method and path. */
const requests: Array<{ method: string; path: string; body: unknown }> = [];
let experimental: Record<string, boolean> = {};
let saved: string[] | null = ['notes', 'plan.md'];
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = input instanceof Request ? input : null;
  const url = new URL(String(request ? request.url : input));
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const raw = init?.body ?? null;
  const body = typeof raw === 'string' ? JSON.parse(raw) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname.endsWith('/workspaces/p1')) return Response.json({ project_id: 'p1', experimental });
  if (url.pathname.endsWith('/workspaces/p1/agents/scout/file-scope')) {
    if (method === 'PUT') saved = (body as { file_scope: string[] | null }).file_scope;
    return Response.json({ agent_name: 'scout', file_scope: saved, updated_at: saved ? '2026-12-13T00:00:00Z' : null });
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch);
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

// The viewer's permission to start sessions is the section's other gate; the probe itself is the SDK's.
let canStart = true;
mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCan: () => ({ allowed: canStart, reason: null, isLoading: false, isError: false }),
}));
const toasts: string[] = [];
const toast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({ ...toast, successToast: (message: string) => toasts.push(message) }));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { FileScopeChoices } = await import('./file-scope-menu');
const { AgentFileScopeSection } = await import('../../customize/agents/agent-file-scope-section');

let root: Root | null = null;
let container: HTMLElement;

beforeEach(() => {
  requests.length = 0;
  toasts.length = 0;
  saved = ['notes', 'plan.md'];
  canStart = true;
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};

async function mount(flags: Record<string, boolean>, node: ReactNode) {
  experimental = flags;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  queryClient.setQueryData(qk.project.summary('p1'), { project_id: 'p1', experimental: flags });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
      </IntlTestProvider>,
    );
  });
  await settle();
}

const fileScopeRequests = () => requests.filter((r) => r.path.includes('/file-scope'));
const ON = { path_access: true, drives: true };

const radios = () =>
  [...container.querySelectorAll<HTMLElement>('[role="radio"]')].map((radio) => ({
    label: radio.closest('label')?.textContent ?? '',
    checked: radio.getAttribute('aria-checked') === 'true',
  }));

test('Files row, none chosen: None of your files is checked, and All reports null', async () => {
  const chosen: Array<string[] | null> = [];
  await mount(ON, <FileScopeChoices projectId="p1" value={[]} onChange={(scope) => chosen.push(scope)} />);
  expect(radios()).toEqual([
    { label: "None of your filesOnly the agent's own view", checked: true },
    { label: 'All your filesEverything in your folder', checked: false },
    { label: 'Choose files…Only the files and folders you pick', checked: false },
  ]);
  const all = [...container.querySelectorAll<HTMLElement>('[role="radio"]')][1]!;
  await act(async () => all.click());
  await settle();
  expect(chosen).toEqual([null]);
  // The row reads nothing: the value comes from its host.
  expect(fileScopeRequests()).toEqual([]);
});

test('Files row, picks: the pick row says how many and is checked; unknown checks nothing', async () => {
  await mount(ON, <FileScopeChoices projectId="p1" value={['notes', 'plan.md']} onChange={() => {}} />);
  expect(radios().map((radio) => radio.checked)).toEqual([false, false, true]);
  expect(radios()[2]!.label).toContain('2 picked');
  await act(async () => root?.unmount());

  await mount(ON, <FileScopeChoices projectId="p1" value={undefined} onChange={() => {}} />);
  expect(radios().map((radio) => radio.checked)).toEqual([false, false, false]);
});

test('section, flag off or no right to start sessions: nothing renders and nothing is read', async () => {
  await mount({ drives: true }, <AgentFileScopeSection projectId="p1" agentName="scout" agentLabel="Scout" />);
  expect(container.innerHTML).toBe('');
  await act(async () => root?.unmount());

  canStart = false;
  await mount(ON, <AgentFileScopeSection projectId="p1" agentName="scout" agentLabel="Scout" />);
  expect(container.innerHTML).toBe('');
  expect(fileScopeRequests()).toEqual([]);
});

test('section, flag on: the saved default as a value, and a choice saves with one PUT', async () => {
  await mount(ON, <AgentFileScopeSection projectId="p1" agentName="scout" agentLabel="Scout" />);
  expect(container.textContent).toContain('Your sessions');
  expect(container.textContent).toContain('Your own default for sessions you start. Memory always stays.');
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Your files: 2 picked"]');
  expect(trigger).not.toBeNull();

  // The menu's None row: the same handler the row calls on select.
  await act(async () => {
    trigger!.dispatchEvent(new browser.PointerEvent('pointerdown', { bubbles: true, button: 0 }) as unknown as Event);
    trigger!.click();
  });
  await settle();
  const none = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (row) => row.textContent === 'None of your files',
  );
  expect(none).toBeDefined();
  await act(async () => none!.click());
  await settle();

  expect(fileScopeRequests().filter((r) => r.method === 'PUT')).toEqual([
    { method: 'PUT', path: '/workspaces/p1/agents/scout/file-scope', body: { file_scope: [] } },
  ]);
  expect(toasts).toEqual(['Default saved']);
  expect(container.querySelector('button[aria-label="Your files: None of your files"]')).not.toBeNull();
});
