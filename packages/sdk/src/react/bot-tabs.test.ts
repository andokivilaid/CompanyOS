import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { MutationObserver, QueryClient } from '@tanstack/react-query';

import { configureKortix } from '../core/http/config';
import type { Bot, BotTab } from '../core/rest/projects-client';
import { qk } from './query-keys';
import { setBotTabsMutation } from './use-bots';

const BOT = {
  bot_id: 'b1',
  project_id: 'p1',
  name: 'Ops',
  description: '',
  instructions: '',
  agent_name: 'b1',
  owner_user_id: '',
  visibility: 'workspace',
  status: 'idle',
  memory_paths: { bot: '', mine: '' },
  memory_layer_keys: { bot: '', mine: '' },
  blocked_connectors: [],
  open_inbox_count: 0,
  access: { use: true, configure: true, share: true },
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  archived_at: null,
  tabs: [],
} satisfies Bot;
const PLAN: BotTab = { id: 'plan', title: 'Plan', kind: 'artifact', ref: 'a1' };

const realFetch = globalThis.fetch;
let answer: () => Response;

beforeEach(() => {
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async () => answer()) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function seeded() {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  queryClient.setQueryData(qk.project.bot('p1', 'b1'), BOT);
  queryClient.setQueryData(qk.project.botList('p1', false), [BOT, { ...BOT, bot_id: 'b2' }]);
  const tabsOf = (botId: string) => ({
    entry: queryClient.getQueryData<Bot>(qk.project.bot('p1', botId))?.tabs,
    listed: queryClient.getQueryData<Bot[]>(qk.project.botList('p1', false))?.find((bot) => bot.bot_id === botId)?.tabs,
  });
  return { queryClient, tabsOf };
}

describe('setBotTabsMutation (useSetBotTabs)', () => {
  test('shows the new tabs in every cached copy of the Bot at once, then keeps the stored list', async () => {
    const { queryClient, tabsOf } = seeded();
    const stored = { ...PLAN, title: 'Launch plan' };
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    answer = () => new Response(JSON.stringify({ bot_id: 'b1', tabs: [stored], can_edit: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = mock(async () => (await held, answer())) as unknown as typeof fetch;
    const observer = new MutationObserver(queryClient, setBotTabsMutation(queryClient, 'p1'));
    const done = observer.mutate({ botId: 'b1', tabs: [PLAN] });
    await Bun.sleep(0);
    expect(tabsOf('b1')).toEqual({ entry: [PLAN], listed: [PLAN] });
    expect(tabsOf('b2').listed).toEqual([]);
    release();
    await done;
    expect(tabsOf('b1')).toEqual({ entry: [stored], listed: [stored] });
  });

  test('a second change from another hook waits for the first, so the server keeps the latest tabs', async () => {
    const { queryClient } = seeded();
    const sent: unknown[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { tabs: BotTab[] };
      // The add answers slowly; without the queue the remove would reach the server first.
      if (body.tabs.length > 0) await firstHeld;
      sent.push(body.tabs);
      return new Response(JSON.stringify({ bot_id: 'b1', tabs: body.tabs, can_edit: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const add = new MutationObserver(queryClient, setBotTabsMutation(queryClient, 'p1')).mutate({ botId: 'b1', tabs: [PLAN] });
    const remove = new MutationObserver(queryClient, setBotTabsMutation(queryClient, 'p1')).mutate({ botId: 'b1', tabs: [] });
    await Bun.sleep(0);
    releaseFirst();
    await Promise.all([add, remove]);
    expect(sent).toEqual([[PLAN], []]);
  });

  test('a refusal puts the earlier tabs back and rejects with the ApiError', async () => {
    const { queryClient, tabsOf } = seeded();
    answer = () => new Response(JSON.stringify({ error: 'Only the owner.', code: 'bot_forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } });
    const observer = new MutationObserver(queryClient, setBotTabsMutation(queryClient, 'p1'));
    const error = await observer.mutate({ botId: 'b1', tabs: [PLAN] }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 403, code: 'bot_forbidden' });
    expect(tabsOf('b1')).toEqual({ entry: [], listed: [] });
  });
});
