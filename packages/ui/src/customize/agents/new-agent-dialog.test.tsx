import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// KRTX-5852: New agent (kortix_v2_ux) creates the agent and opens its own chat.
// No My Kortix session stands between the name and the agent.

const win = new Window({ url: 'https://example.test/' });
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
const { defaultUiNavigation, UiProvider } = await import('../../providers/ui-provider');
const { NewAgentDialog } = await import('./new-agent-dialog');
const { QuickAgentDialog } = await import('./quick-agent-dialog');

const PROJECT = 'synthetic-project';
const pushes: string[] = [];
const navigation = { ...defaultUiNavigation, useRouter: () => ({ ...defaultUiNavigation.useRouter(), push: (href: string) => pushes.push(href) }) };

/** The network boundary. `create` answers each `POST /bots` in turn, once `held` resolves. */
const requests: string[] = [];
let assignmentStatus = 201;
function serve(create: { status: number; body: unknown }[], held: Promise<void> = Promise.resolve(), allowed: string[] = []) {
  configureKortix({
    backendUrl: 'http://backend.test/v1',
    getToken: async () => 'synthetic-token',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const call = `${(init?.method ?? 'GET').toUpperCase()} ${url.pathname.replace('/v1', '')}`;
      requests.push(init?.body ? `${call} ${String(init.body)}` : call);
      if (call === `GET /workspaces/${PROJECT}`) return Response.json({ project_id: PROJECT, account_id: 'account', name: 'Northwind', experimental: { kortix_v2_ux: true } });
      if (call === `POST /workspaces/${PROJECT}/bots`) {
        const answer = create.shift() ?? { status: 500, body: { error: 'unexpected' } };
        await held;
        return Response.json(answer.body, { status: answer.status });
      }
      if (call === 'GET /me') return Response.json({ user_id: 'ana', email: 'ana@example.test' });
      if (call.endsWith('/effective:batch')) {
        const { probes } = JSON.parse(String(init?.body)) as { probes: { action: string }[] };
        return Response.json({ results: probes.map(({ action }) => ({ action, allowed: allowed.includes(action), reason: 'test' })) });
      }
      if (call === `GET /workspaces/${PROJECT}/access`)
        return Response.json({ viewer_user_id: 'ana', members: [{ user_id: 'ana', email: 'ana@example.test' }, { user_id: 'bo', email: 'bo@example.test' }], group_access: [] });
      if (call === 'POST /accounts/account/iam/assignments') return Response.json({}, { status: assignmentStatus });
      return Response.json({ error: 'not_found' }, { status: 404 });
    },
  });
}

let root: Root | undefined;
let open = true;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  requests.length = 0;
  pushes.length = 0;
  open = true;
  assignmentStatus = 201;
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  configureKortix({ backendUrl: '', getToken: async () => null });
  void win.happyDOM.close();
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

async function mount(dialog: 'new' | 'quick') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const props = { projectId: PROJECT, open: true, onOpenChange: (next: boolean) => void (open = next) };
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <UiProvider navigation={navigation}>{dialog === 'new' ? <NewAgentDialog {...props} /> : <QuickAgentDialog {...props} />}</UiProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const nameField = () => {
  const input = document.querySelector('input');
  if (!input) throw new Error('Expected the name field');
  return input;
};

async function typeName(text: string) {
  const input = nameField();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit() {
  const form = document.querySelector('form');
  if (!form) throw new Error('Expected the create form');
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await settle();
}

const BOT = { bot_id: 'market-scan', project_id: PROJECT, name: 'Market Scan', builtin: false };
const creates = () => requests.filter((r) => r.startsWith(`POST /workspaces/${PROJECT}/bots`));
const sessionCalls = () => requests.filter((r) => r.includes('/sessions'));

describe('New agent with kortix_v2_ux on', () => {
  test('Create makes the agent once and opens its chat; no session is created', async () => {
    let answer = () => {};
    serve([{ status: 201, body: BOT }], new Promise((resolve) => (answer = resolve)));
    await mount('new');
    await typeName('Market Scan');
    // A second click while the create runs sends nothing.
    await submit();
    await submit();
    await act(async () => answer());
    await settle();
    expect(creates()).toEqual([`POST /workspaces/${PROJECT}/bots {"name":"Market Scan"}`]);
    expect(sessionCalls()).toEqual([]);
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
    expect(open).toBe(false);
  });

  test('closing creates nothing and opens nothing', async () => {
    serve([]);
    await mount('new');
    await typeName('Market Scan');
    const close = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Close' || b.getAttribute('aria-label') === 'Close');
    await act(async () => close?.click());
    expect(open).toBe(false);
    expect(creates()).toEqual([]);
    expect(pushes).toEqual([]);
  });

  test('a failed create keeps the dialog and the name; the retry opens the one agent it made', async () => {
    serve([
      { status: 500, body: { error: 'internal', message: 'The config write failed.' } },
      { status: 201, body: BOT },
    ]);
    await mount('new');
    await typeName('Market Scan');
    await submit();
    expect(open).toBe(true);
    expect(nameField().value).toBe('Market Scan');
    expect(pushes).toEqual([]);
    await submit();
    expect(creates()).toHaveLength(2);
    expect(sessionCalls()).toEqual([]);
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
  });

  // The Agents page and both sidebar lists mount the one-field dialog directly.
  test('the one-field dialog opens the new chat by itself, for every caller', async () => {
    serve([{ status: 201, body: BOT }]);
    await mount('quick');
    await typeName('Market Scan');
    await submit();
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
  });

  const press = async (element: Element | undefined | null) => {
    if (!element) throw new Error('Expected a control to press');
    await act(async () => {
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) element.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();
  };
  const byText = (selector: string, text: string) => [...document.querySelectorAll(selector)].find((e) => e.textContent?.includes(text));
  const accessControl = () => [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.startsWith('Access: '));
  const grants = () => requests.filter((r) => r.startsWith('POST /accounts/account/iam/assignments'));

  test('without the right to share, Access is a plain word and no person can be added', async () => {
    serve([{ status: 201, body: BOT }]);
    await mount('quick');
    expect(document.querySelector('[role="combobox"][aria-label="Access"]')).toBeNull();
    expect(document.body.textContent).toContain('Only you');
    expect(accessControl()).toBeUndefined();
  });

  test('a person picked gets the agent once it exists', async () => {
    serve([{ status: 201, body: BOT }], undefined, ['project.members.manage']);
    await mount('quick');
    await typeName('Market Scan');
    await press(accessControl());
    await press(byText('[cmdk-item]', 'bo@example.test'));
    expect(grants()).toEqual([]);
    await submit();
    expect(creates()).toEqual([`POST /workspaces/${PROJECT}/bots {"name":"Market Scan"}`]);
    expect(grants()).toHaveLength(1);
    expect(grants()[0]).toContain('"principal_id":"bo"');
    expect(grants()[0]).toContain('"object_id":"market-scan"');
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
  });

  test('the people search narrows the list, and a second pick takes the person off again', async () => {
    serve([{ status: 201, body: BOT }], undefined, ['project.members.manage']);
    await mount('quick');
    await press(accessControl());
    const search = document.querySelector<HTMLInputElement>('[cmdk-input]');
    const type = (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, text);
        search?.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('nobody');
    expect(byText('[cmdk-item]', 'bo@example.test')).toBeUndefined();
    await type('bo@');
    await press(byText('[cmdk-item]', 'bo@example.test'));
    expect(accessControl()?.getAttribute('aria-label')).toBe('Access: bo@example.test');
    await press(byText('[cmdk-item]', 'bo@example.test'));
    expect(accessControl()?.getAttribute('aria-label')).toBe('Access: Only you');
  });

  test('a person who could not be added does not lose the agent: it opens, and is not created again', async () => {
    assignmentStatus = 500;
    serve([{ status: 201, body: BOT }], undefined, ['project.members.manage']);
    await mount('quick');
    await typeName('Market Scan');
    await press(accessControl());
    await press(byText('[cmdk-item]', 'bo@example.test'));
    await submit();
    expect(creates()).toHaveLength(1);
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
    expect(open).toBe(false);
  });
});
