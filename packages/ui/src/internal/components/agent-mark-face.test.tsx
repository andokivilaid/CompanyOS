import { afterAll, afterEach, expect, jest, spyOn, test } from 'bun:test';
import { configureKortix, type Bot } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { AgentFacesProvider } from './agent-faces-provider';
import { AgentInlineMark, AgentMark } from './agent-mark';
import { BotMarkTile } from './bot-mark';

const browser = new Window({ url: 'http://localhost/workspaces/p1' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement,
  Element: browser.Element, Node: browser.Node, MutationObserver: browser.MutationObserver,
  getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response('{}', { status: 500 })) as never);

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  fetchSpy.mockClear();
});
afterAll(() => {
  fetchSpy.mockRestore();
  for (const [key, original] of originals) {
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function render(node: ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}

/** Shape and finish of each avatar drawn, in order. */
const drawn = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLElement>('[data-slot="pixel-bot-avatar"]')].map((el) => `${el.dataset.shape}/${el.dataset.finish}`);

const bot = (fields: Partial<Bot>) => ({ bot_id: 'writer', name: 'Writer', ...fields }) as Bot;
const saved = { shape: 'vinyl-neko', finish: 'flat2d' } as Bot['avatar'];

function workspace(client: QueryClient, children: ReactNode) {
  return (
    <QueryClientProvider client={client}>
      <AgentFacesProvider projectId="p1">{children}</AgentFacesProvider>
    </QueryClientProvider>
  );
}

function cachedWorkspace(bots: Bot[]): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(qk.project.summary('p1'), { project_id: 'p1', experimental: { kortix_v2_ux: true } });
  client.setQueryData(qk.project.detail('p1'), { config: { agents: [{ name: 'writer' }, { name: 'helper' }] } });
  client.setQueryData(qk.project.botList('p1', true), bots);
  return client;
}

test('a mark draws the saved avatar from the cached roster, and a new one at once', async () => {
  const client = cachedWorkspace([bot({ avatar: saved })]);
  const host = await render(workspace(client, <AgentMark slug="writer" hint={false} />));
  expect(drawn(host)).toEqual(['vinyl-neko/flat2d']);
  expect(fetchSpy).not.toHaveBeenCalled();

  await act(async () => {
    client.setQueryData(qk.project.botList('p1', true), [bot({ avatar: { ...saved, finish: 'ceramic' } as Bot['avatar'] })]);
    // React Query notifies its readers in the next task.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(drawn(host)).toEqual(['vinyl-neko/ceramic']);
});

test('on a page with no Agents list, a roster that failed is read again after 30 s and gives the saved avatar', async () => {
  let reads = 0;
  let failing = true;
  configureKortix({
    backendUrl: 'http://test.local',
    getToken: async () => 'token',
    fetch: async () => {
      reads += 1;
      return failing ? Response.json({}, { status: 500 }) : Response.json({ bots: [bot({ avatar: saved })] });
    },
  });
  const client = cachedWorkspace([]);
  client.removeQueries({ queryKey: qk.project.botList('p1', true) });
  // query-core loaded before this file's window: without this it schedules no refetch.
  environmentManager.setIsServer(() => false);
  jest.useFakeTimers();
  const pass = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
      for (let hop = 0; hop < 50; hop++) await Promise.resolve();
      jest.advanceTimersByTime(1);
    });
  try {
    const host = await render(workspace(client, <AgentMark slug="writer" hint={false} />));
    await pass(0);
    failing = false;
    await pass(29_000);
    expect(reads).toBe(1);
    await pass(1_000);
    expect(reads).toBe(2);
    expect(drawn(host)).toEqual(['vinyl-neko/flat2d']);
  } finally {
    jest.useRealTimers();
    environmentManager.setIsServer(() => true);
  }
});

test('an agent the roster leaves out draws the avatar its config holds', async () => {
  const client = cachedWorkspace([bot({})]);
  const host = await render(workspace(client, <AgentMark slug="helper" hint={false} />));
  await act(async () => {
    client.setQueryData(['agent-config', 'p1', 'helper'], { agent: 'helper', block: { behavior: { avatar: saved } } });
  });
  expect(drawn(host)).toEqual(['vinyl-neko/flat2d']);
});

test("without a saved avatar, in or out of a workspace, a mark is the agent page's default face", async () => {
  const faces = (
    <>
      <BotMarkTile bot={{ bot_id: 'writer', color: null, avatar: null, builtin: false }} tile={112} />
      <AgentMark slug="writer" />
    </>
  );
  const inside = drawn(await render(workspace(cachedWorkspace([bot({ avatar: null })]), faces)));
  expect(inside).toHaveLength(2);
  expect(inside[1]).toBe(inside[0]!);
  await act(async () => root?.unmount());
  expect(drawn(await render(faces))).toEqual(inside);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('My Kortix keeps the Kortix logo under both of its names, and a subagent keeps its pixel mark', async () => {
  const host = await render(
    <>
      <AgentMark slug="mykortix" hint={false} />
      <AgentMark slug="meta" hint={false} />
      <AgentInlineMark slug="some-subagent" />
    </>,
  );
  expect(drawn(host)).toEqual([]);
  expect(host.querySelectorAll('svg[viewBox="0 0 30 25"]')).toHaveLength(2);
  expect(host.querySelectorAll('svg[shape-rendering="crispEdges"]')).toHaveLength(1);
});
