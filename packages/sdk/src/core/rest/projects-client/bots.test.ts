import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import { createKortix } from '../../client/kortix';
import {
  BOT_CAPABILITIES,
  addBotChannel,
  archiveBot,
  createBot,
  createBotImessagePairing,
  getBot,
  listBotChannels,
  listBotImessageHandles,
  addBotMember,
  listBotInbox,
  listBotMembers,
  listAllBotRuns,
  listBotRuns,
  listBots,
  markBotRead,
  markBotUnread,
  openBotChat,
  removeBotChannel,
  removeBotImessageHandle,
  removeBotMember,
  resolveBotInboxItem,
  getBotLayout,
  setBotLayout,
  setBotTabs,
  unarchiveBot,
  updateBot,
  createBotTask,
  getBotTask,
  listBotTasks,
  requestBotSuggestions,
  updateBotTask,
  listBotMessages,
  sendBotMessage,
  type Bot,
  type BotAvatar,
  type BotMessage,
  type BotMessagesResponse,
  type BotTask,
  type BotTaskCounts,
  type BotTaskDetail,
  type BotTaskListResponse,
  type BotChannel,
  type BotChat,
  type BotImessageHandle,
  type BotImessagePairing,
  type BotInboxItem,
  type BotLayout,
  type BotMember,
  type BotRun,
  type BotTab,
  type BotTabsResponse,
} from './bots';
import { getNeedsYou, type NeedsYouResponse } from './needs-you';

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

type Call = { key: string; body: unknown };

function serve(routes: Record<string, { status: number; body: unknown }>, calls: Call[]) {
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url.pathname}${url.search}`;
    const raw = init.body != null ? await new Response(init.body as BodyInit).text() : '';
    calls.push({ key, body: raw ? JSON.parse(raw) : null });
    const route = routes[key] ?? { status: 404, body: { error: 'bot_not_found', message: 'Not found.' } };
    if (route.body === null) return new Response(null, { status: route.status });
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const BOT: Bot = {
  bot_id: 'b1',
  project_id: 'p1',
  name: 'Ops',
  description: '',
  instructions: 'Keep the release notes current.',
  agent_name: null,
  owner_user_id: 'u1',
  visibility: 'workspace',
  status: 'idle',
  memory_paths: { bot: '/Company/Bots/ops/Memory', mine: '/Users/u1/Bots/ops/Memory' },
  memory_layer_keys: { bot: 'bot:b1', mine: 'bot:b1:me' },
  blocked_connectors: [],
  open_inbox_count: 0,
  access: { use: true, configure: true, share: true },
  created_at: '2026-11-28T00:00:00Z',
  updated_at: '2026-11-28T00:00:00Z',
  archived_at: null,
};
const CHAT: BotChat = { bot_id: 'b1', session_id: 's1', generation: 2, previous_session_ids: ['s0'], member_count: 2 };
const MEMBER: BotMember = { principal_type: 'member', principal_id: 'u2', added_by_user_id: 'u1', created_at: BOT.created_at };
const RUN: BotRun = {
  run_id: 'r1', bot_id: 'b1', session_id: 's2', parent_session_id: 's1', trigger: 'child', requested_by_user_id: 'u1',
  space_id: null, title: 'Draft notes', status: 'running', created_at: BOT.created_at, finished_at: null,
};
const ITEM: BotInboxItem = {
  item_id: 'i1', bot_id: 'b1', kind: 'decision', title: 'Ship today?', body: '', options: ['yes', 'no'], recommended: 'yes',
  link: null, session_id: 's1', for_user_id: 'u1', space_id: null, status: 'open', answer: null, answered_by_user_id: null,
  created_at: BOT.created_at, resolved_at: null,
};
const CHANNEL: BotChannel = { bot_id: 'b1', space_id: 'sp1', added_by_user_id: 'u1', created_at: BOT.created_at };
const PAIRING: BotImessagePairing = {
  code: 'K7M2QX',
  expires_at: '2026-11-28T00:15:00Z',
  sms_url: 'sms:+15550000000&body=Connect%20to%20Ops%3A%20K7M2QX',
  qr_url: 'sms:+15550000000&body=Connect%20to%20Ops%3A%20K7M2QX',
  line_handle: '+15550000000',
};
const HANDLE: BotImessageHandle = { handle: '+15551230001', bot_id: 'b1', user_id: 'u1', created_at: BOT.created_at, last_message_at: null };

describe('bots client', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown }> = {};
  beforeEach(() => {
    calls = [];
    for (const key of Object.keys(routes)) delete routes[key];
    serve(routes, calls);
  });

  test('list reads the bots and sends archived=1 only when asked', async () => {
    routes['GET /workspaces/p1/bots'] = { status: 200, body: { bots: [BOT] } };
    routes['GET /workspaces/p1/bots?archived=1'] = { status: 200, body: { bots: [BOT, { ...BOT, bot_id: 'b2', status: 'archived' }] } };
    expect((await listBots('p1')).map((b) => b.bot_id)).toEqual(['b1']);
    expect((await listBots('p1', { archived: false })).map((b) => b.bot_id)).toEqual(['b1']);
    expect((await listBots('p1', { archived: true })).map((b) => b.status)).toEqual(['idle', 'archived']);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/bots', 'GET /workspaces/p1/bots', 'GET /workspaces/p1/bots?archived=1']);
  });

  test('create, get, update, archive and unarchive send their method, route and body and return the Bot', async () => {
    routes['POST /workspaces/p1/bots'] = { status: 201, body: BOT };
    routes['GET /workspaces/p1/bots/b1'] = { status: 200, body: BOT };
    routes['PATCH /workspaces/p1/bots/b1'] = { status: 200, body: { ...BOT, name: 'Ops bot' } };
    routes['POST /workspaces/p1/bots/b1/archive'] = { status: 200, body: { ...BOT, status: 'archived', archived_at: BOT.updated_at } };
    routes['POST /workspaces/p1/bots/b1/unarchive'] = { status: 200, body: BOT };
    expect((await createBot('p1', { name: 'Ops', visibility: 'workspace' })).bot_id).toBe('b1');
    expect((await getBot('p1', 'b1')).instructions).toBe(BOT.instructions);
    expect((await updateBot('p1', 'b1', { name: 'Ops bot', agent_name: null })).name).toBe('Ops bot');
    expect((await archiveBot('p1', 'b1')).status).toBe('archived');
    expect((await unarchiveBot('p1', 'b1')).archived_at).toBeNull();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots', { name: 'Ops', visibility: 'workspace' }],
      ['GET /workspaces/p1/bots/b1', null],
      ['PATCH /workspaces/p1/bots/b1', { name: 'Ops bot', agent_name: null }],
      ['POST /workspaces/p1/bots/b1/archive', {}],
      ['POST /workspaces/p1/bots/b1/unarchive', {}],
    ]);
  });

  test('create and update round-trip BotAvatar configuration and clear it with null', async () => {
    const avatar: BotAvatar = {
      kind: 'pixel-bot',
      shape: 'vinyl-neko',
      color: '#7c3aed',
      finish: 'flat2d',
      grid_size: 28,
      led_color: 'mint',
      display_mode: 'icon',
      eye_style: 'blocks',
      work_style: 'wave',
      icon_name: 'Rocket',
    };
    routes['POST /workspaces/p1/bots'] = { status: 201, body: { ...BOT, avatar } };
    routes['PATCH /workspaces/p1/bots/b1'] = { status: 200, body: { ...BOT, avatar: null } };
    const created = await createBot('p1', { name: 'Ops', color: '#7c3aed', avatar });
    expect(created.avatar).toEqual(avatar);
    const cleared = await updateBot('p1', 'b1', { avatar: null });
    expect(cleared.avatar).toBeNull();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots', { name: 'Ops', color: '#7c3aed', avatar }],
      ['PATCH /workspaces/p1/bots/b1', { avatar: null }],
    ]);
  });

  test('chat POSTs the chat route and returns the session to open', async () => {
    routes['POST /workspaces/p1/bots/b1/chat'] = { status: 200, body: CHAT };
    const chat = await openBotChat('p1', 'b1');
    expect([chat.session_id, chat.generation, chat.previous_session_ids, chat.member_count]).toEqual(['s1', 2, ['s0'], 2]);
    expect(calls).toEqual([{ key: 'POST /workspaces/p1/bots/b1/chat', body: {} }]);
  });

  test('chat with `threads: true` asks for the threaded chat (`?threads=1`); without it the route stays the legacy one', async () => {
    routes['POST /workspaces/p1/bots/b1/chat?threads=1'] = { status: 200, body: CHAT };
    routes['POST /workspaces/p1/bots/b1/chat'] = { status: 200, body: CHAT };
    await openBotChat('p1', 'b1', { threads: true });
    await openBotChat('p1', 'b1', { threads: false });
    expect(calls.map((c) => c.key)).toEqual(['POST /workspaces/p1/bots/b1/chat?threads=1', 'POST /workspaces/p1/bots/b1/chat']);
  });

  test('a chat with threads carries its chat_id and its workers as the server sent them', async () => {
    const threaded: BotChat = {
      ...CHAT,
      chat_id: '7a1c1b1e-2222-4222-8222-222222222222',
      workers: [
        { run_id: '7a1c1b1e-7777-4777-8777-777777777777', session_id: 's3', thread_root_id: '7a1c1b1e-5555-4555-8555-555555555555', status: 'running', created_at: BOT.created_at },
      ],
    };
    routes['POST /workspaces/p1/bots/b1/chat'] = { status: 200, body: threaded };
    const chat = await openBotChat('p1', 'b1');
    expect(chat.chat_id).toBe(threaded.chat_id);
    expect(chat.workers).toEqual(threaded.workers);
  });

  test('runs, inbox and channels unwrap their lists; the inbox sends its status filter', async () => {
    routes['GET /workspaces/p1/bots/b1/runs'] = { status: 200, body: { runs: [RUN] } };
    routes['GET /workspaces/p1/bots/b1/inbox'] = { status: 200, body: { items: [ITEM] } };
    routes['GET /workspaces/p1/bots/b1/inbox?status=open'] = { status: 200, body: { items: [ITEM] } };
    routes['GET /workspaces/p1/bots/b1/channels'] = { status: 200, body: { channels: [CHANNEL] } };
    expect((await listBotRuns('p1', 'b1'))[0]!.trigger).toBe('child');
    expect((await listBotInbox('p1', 'b1'))[0]!.item_id).toBe('i1');
    expect((await listBotInbox('p1', 'b1', { status: 'open' }))[0]!.options).toEqual(['yes', 'no']);
    expect((await listBotChannels('p1', 'b1'))[0]!.space_id).toBe('sp1');
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/p1/bots/b1/runs',
      'GET /workspaces/p1/bots/b1/inbox',
      'GET /workspaces/p1/bots/b1/inbox?status=open',
      'GET /workspaces/p1/bots/b1/channels',
    ]);
  });

  test('resolve POSTs the answer; a report resolves with an empty body', async () => {
    routes['POST /workspaces/p1/bots/b1/inbox/i1/resolve'] = { status: 200, body: { ...ITEM, status: 'resolved', answer: 'yes' } };
    expect((await resolveBotInboxItem('p1', 'b1', 'i1', { answer: 'yes' })).status).toBe('resolved');
    await resolveBotInboxItem('p1', 'b1', 'i1');
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots/b1/inbox/i1/resolve', { answer: 'yes' }],
      ['POST /workspaces/p1/bots/b1/inbox/i1/resolve', {}],
    ]);
  });

  test('a channel is added with PUT and removed with DELETE (204)', async () => {
    routes['PUT /workspaces/p1/bots/b1/channels/sp1'] = { status: 200, body: CHANNEL };
    routes['DELETE /workspaces/p1/bots/b1/channels/sp1'] = { status: 204, body: null };
    expect((await addBotChannel('p1', 'b1', 'sp1')).added_by_user_id).toBe('u1');
    expect(await removeBotChannel('p1', 'b1', 'sp1')).toBeUndefined();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['PUT /workspaces/p1/bots/b1/channels/sp1', {}],
      ['DELETE /workspaces/p1/bots/b1/channels/sp1', null],
    ]);
  });

  test('members are listed, added with PUT and removed with DELETE (204) at /members/:type/:id', async () => {
    routes['GET /workspaces/p1/bots/b1/members'] = { status: 200, body: { members: [MEMBER] } };
    routes['PUT /workspaces/p1/bots/b1/members/member/u2'] = { status: 200, body: MEMBER };
    routes['PUT /workspaces/p1/bots/b1/members/group/g1'] = { status: 200, body: { ...MEMBER, principal_type: 'group', principal_id: 'g1' } };
    routes['DELETE /workspaces/p1/bots/b1/members/member/u2'] = { status: 204, body: null };
    expect((await listBotMembers('p1', 'b1')).map((m) => m.principal_id)).toEqual(['u2']);
    expect((await addBotMember('p1', 'b1', 'member', 'u2')).added_by_user_id).toBe('u1');
    expect((await addBotMember('p1', 'b1', 'group', 'g1')).principal_type).toBe('group');
    expect(await removeBotMember('p1', 'b1', 'member', 'u2')).toBeUndefined();
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['GET /workspaces/p1/bots/b1/members', null],
      ['PUT /workspaces/p1/bots/b1/members/member/u2', {}],
      ['PUT /workspaces/p1/bots/b1/members/group/g1', {}],
      ['DELETE /workspaces/p1/bots/b1/members/member/u2', null],
    ]);
  });

  test('a member refusal rejects with the ApiError: 400 bot_invalid, 403 bot_forbidden', async () => {
    routes['PUT /workspaces/p1/bots/b1/members/member/x'] = { status: 400, body: { error: 'No such person in this workspace.', code: 'bot_invalid' } };
    routes['DELETE /workspaces/p1/bots/b1/members/member/u2'] = { status: 403, body: { error: 'Needs share.', code: 'bot_forbidden' } };
    const added = await addBotMember('p1', 'b1', 'member', 'x').catch((e: unknown) => e);
    expect(added).toBeInstanceOf(ApiError);
    expect((added as ApiError).status).toBe(400);
    const removed = await removeBotMember('p1', 'b1', 'member', 'u2').catch((e: unknown) => e);
    expect((removed as ApiError).status).toBe(403);
    await expect(addBotMember('p1', 'b1', 'member', '..')).rejects.toThrow(/principal id/);
  });

  test('iMessage: pairing POSTs an empty body and returns the code; handles GETs and unwraps the list', async () => {
    routes['POST /workspaces/p1/bots/b1/imessage/pairing'] = { status: 201, body: PAIRING };
    routes['GET /workspaces/p1/bots/b1/imessage/handles'] = { status: 200, body: { available: true, handles: [HANDLE] } };
    const pairing = await createBotImessagePairing('p1', 'b1');
    expect([pairing.code, pairing.line_handle, pairing.sms_url]).toEqual([PAIRING.code, PAIRING.line_handle, PAIRING.sms_url]);
    expect(await listBotImessageHandles('p1', 'b1')).toEqual({ available: true, handles: [HANDLE] });
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots/b1/imessage/pairing', {}],
      ['GET /workspaces/p1/bots/b1/imessage/handles', null],
    ]);
  });

  test('iMessage: remove DELETEs the handle with "+" and "@" percent-encoded (204)', async () => {
    routes['DELETE /workspaces/p1/bots/b1/imessage/handles/%2B1555'] = { status: 204, body: null };
    routes['DELETE /workspaces/p1/bots/b1/imessage/handles/ana%40example.com'] = { status: 204, body: null };
    expect(await removeBotImessageHandle('p1', 'b1', '+1555')).toBeUndefined();
    expect(await removeBotImessageHandle('p1', 'b1', 'ana@example.com')).toBeUndefined();
    expect(calls.map((c) => c.key)).toEqual([
      'DELETE /workspaces/p1/bots/b1/imessage/handles/%2B1555',
      'DELETE /workspaces/p1/bots/b1/imessage/handles/ana%40example.com',
    ]);
    await expect(removeBotImessageHandle('p1', 'b1', '..')).rejects.toThrow(/handle/);
    expect(calls).toHaveLength(2);
  });

  test('iMessage: no provider on the server lists available: false and pairing rejects 404 imessage_unavailable', async () => {
    routes['GET /workspaces/p1/bots/b1/imessage/handles'] = { status: 200, body: { available: false, handles: [] } };
    routes['POST /workspaces/p1/bots/b1/imessage/pairing'] = { status: 404, body: { error: 'iMessage is not available on this server.', code: 'imessage_unavailable' } };
    expect(await listBotImessageHandles('p1', 'b1')).toEqual({ available: false, handles: [] });
    const error = await createBotImessagePairing('p1', 'b1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).code).toBe('imessage_unavailable');
  });

  test('iMessage: a flag-off refusal rejects with the ApiError and its feature_disabled code', async () => {
    routes['POST /workspaces/p1/bots/b1/imessage/pairing'] = { status: 403, body: { error: 'iMessage is off.', code: 'feature_disabled' } };
    const error = await createBotImessagePairing('p1', 'b1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect((error as ApiError).code).toBe('feature_disabled');
  });

  test('ids are path-encoded, and a "." or ".." id is refused before any request', async () => {
    routes['GET /workspaces/p1/bots/a%2Fb'] = { status: 200, body: BOT };
    await getBot('p1', 'a/b');
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/bots/a%2Fb']);
    await expect(getBot('p1', '..')).rejects.toThrow(/bot id/);
    await expect(getBot('', 'b1')).rejects.toThrow(/workspace id/);
    expect(calls).toHaveLength(1);
  });

  test('setBotTabs PUTs the whole ordered list and returns the tabs as stored', async () => {
    const tabs: BotTab[] = [
      { id: 'plan', title: 'Plan', kind: 'artifact', ref: 'a1' },
      { id: 'drive', title: 'Drive', kind: 'page', ref: 'drive' },
    ];
    const stored: BotTabsResponse = { bot_id: 'b1', tabs, can_edit: true };
    routes['PUT /workspaces/p1/bots/b1/tabs'] = { status: 200, body: stored };
    expect(await setBotTabs('p1', 'b1', tabs)).toEqual(stored);
    expect(calls.map((c) => [c.key, c.body])).toEqual([['PUT /workspaces/p1/bots/b1/tabs', { tabs }]]);
    // The Bot read carries the same list.
    const bot: Bot = { ...BOT, tabs };
    expect(bot.tabs?.map((tab) => tab.kind)).toEqual(['artifact', 'page']);
  });

  test('setBotTabs rejects a refusal with ApiError and never reaches the host error handler', async () => {
    const errors: unknown[] = [];
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError: (e: unknown) => errors.push(e) });
    routes['PUT /workspaces/p1/bots/b1/tabs'] = { status: 403, body: { error: "A session changes the tabs of its own agent's page only.", code: 'bot_forbidden' } };
    const error = await setBotTabs('p1', 'b1', []).catch((e: unknown) => e);
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, code: 'bot_forbidden' });
    expect(errors).toEqual([]);
  });

  test('getBotLayout and setBotLayout read and replace the caller\'s own arrangement', async () => {
    const layout: BotLayout = { sections: [{ id: 's1', name: 'Work', agents: ['b1'] }], pins: { top: ['b1'], rail: [] } };
    routes['GET /workspaces/p1/bot-layout'] = { status: 200, body: { layout: null, updated_at: null } };
    routes['PUT /workspaces/p1/bot-layout'] = { status: 200, body: { layout, updated_at: '2026-12-24T00:00:00.000Z' } };
    expect(await getBotLayout('p1')).toEqual({ layout: null, updated_at: null });
    expect(await setBotLayout('p1', layout, { keepalive: true })).toEqual({ layout, updated_at: '2026-12-24T00:00:00.000Z' });
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/bot-layout', 'PUT /workspaces/p1/bot-layout']);
    expect(calls[1]?.body).toEqual(layout);
  });

  test('an API without the arrangement route rejects with a 404 and never reaches the host error handler', async () => {
    const errors: unknown[] = [];
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError: (e: unknown) => errors.push(e) });
    routes['GET /workspaces/p1/bot-layout'] = { status: 404, body: { error: 'Not found' } };
    const error = await getBotLayout('p1').catch((e: unknown) => e);
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(error).toMatchObject({ status: 404 });
    expect(errors).toEqual([]);
  });

  test('an API refusal rejects with the ApiError and its code', async () => {
    routes['PATCH /workspaces/p1/bots/b1'] = { status: 403, body: { error: 'bot_forbidden', message: 'Needs configure.' } };
    const error = await updateBot('p1', 'b1', { visibility: 'private' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
  });
});

describe('bots client v1 (Bots = Agents)', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown }> = {};
  beforeEach(() => {
    calls = [];
    for (const key of Object.keys(routes)) delete routes[key];
    serve(routes, calls);
  });

  const NEEDS_YOU: NeedsYouResponse = {
    items: [
      {
        id: 'ask:q1', kind: 'question', title: 'Which branch?', detail: null, agent_name: 'ops', bot_id: 'ops',
        session_id: 's1', created_at: BOT.created_at, resolved_at: null, href: '/sessions/s1',
      },
    ],
    resolved_today: [],
    by_bot: { ops: 1 },
  };

  test('BOT_CAPABILITIES lists the three experimental capabilities in wire order', () => {
    expect([...BOT_CAPABILITIES]).toEqual(['vault', 'payments', 'browser']);
  });

  test('markBotRead POSTs an empty body to /bots/:botId/read and resolves on 204 or a JSON body', async () => {
    routes['POST /workspaces/p1/bots/ops/read'] = { status: 204, body: null };
    expect(await markBotRead('p1', 'ops')).toBeUndefined();
    routes['POST /workspaces/p1/bots/ops/read'] = { status: 200, body: { ok: true } };
    expect(await markBotRead('p1', 'ops')).toBeUndefined();
    expect(calls).toEqual([
      { key: 'POST /workspaces/p1/bots/ops/read', body: {} },
      { key: 'POST /workspaces/p1/bots/ops/read', body: {} },
    ]);
    await expect(markBotRead('p1', '..')).rejects.toThrow(/bot id/);
    expect(calls).toHaveLength(2);
  });

  test('markBotUnread POSTs { unread: true } to the same route', async () => {
    routes['POST /workspaces/p1/bots/ops/read'] = { status: 204, body: null };
    expect(await markBotUnread('p1', 'ops')).toBeUndefined();
    expect(calls).toEqual([{ key: 'POST /workspaces/p1/bots/ops/read', body: { unread: true } }]);
  });

  test('markBotRead rejects with the ApiError when the Bot is not the caller\'s (404 bot_not_found)', async () => {
    const error = await markBotRead('p1', 'ghost').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
  });

  test('listAllBotRuns GETs /bot-runs and unwraps the runs', async () => {
    routes['GET /workspaces/p1/bot-runs'] = { status: 200, body: { runs: [RUN, { ...RUN, run_id: 'r2', bot_id: 'b2', status: 'done' }] } };
    expect((await listAllBotRuns('p1')).map((r) => [r.run_id, r.bot_id])).toEqual([['r1', 'b1'], ['r2', 'b2']]);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/p1/bot-runs']);
    await expect(listAllBotRuns('')).rejects.toThrow(/workspace id/);
  });

  test('getNeedsYou GETs /needs-you, sends ?bot= only when asked, and returns the whole response', async () => {
    routes['GET /workspaces/p1/needs-you'] = { status: 200, body: NEEDS_YOU };
    routes['GET /workspaces/p1/needs-you?bot=ops%2Fx'] = { status: 200, body: { ...NEEDS_YOU, by_bot: {} } };
    expect(await getNeedsYou('p1')).toEqual(NEEDS_YOU);
    expect((await getNeedsYou('p1', {})).by_bot).toEqual({ ops: 1 });
    expect((await getNeedsYou('p1', { bot: 'ops/x' })).by_bot).toEqual({});
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/p1/needs-you',
      'GET /workspaces/p1/needs-you',
      'GET /workspaces/p1/needs-you?bot=ops%2Fx',
    ]);
  });

  test('getNeedsYou keeps the bot and encodes the page cursor', async () => {
    routes['GET /workspaces/p1/needs-you?bot=ops&cursor=a%2Fb'] = { status: 200, body: { ...NEEDS_YOU, total: 201, next_cursor: null } };
    expect(await getNeedsYou('p1', { bot: 'ops', cursor: 'a/b' })).toMatchObject({ total: 201, next_cursor: null });
  });

  test('getNeedsYou sends the caller\'s time zone as ?tz= when given', async () => {
    routes['GET /workspaces/p1/needs-you?tz=Asia%2FKolkata'] = { status: 200, body: NEEDS_YOU };
    routes['GET /workspaces/p1/needs-you?bot=ops&tz=America%2FNew_York'] = { status: 200, body: NEEDS_YOU };
    await getNeedsYou('p1', { tz: 'Asia/Kolkata' });
    await getNeedsYou('p1', { bot: 'ops', tz: 'America/New_York' });
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/p1/needs-you?tz=Asia%2FKolkata',
      'GET /workspaces/p1/needs-you?bot=ops&tz=America%2FNew_York',
    ]);
  });

  test('create and update send the v1 agent fields as given', async () => {
    routes['POST /workspaces/p1/bots'] = { status: 201, body: BOT };
    routes['PATCH /workspaces/p1/bots/ops'] = { status: 200, body: BOT };
    await createBot('p1', { name: 'Ops', color: '#1f6feb', model: null });
    await updateBot('p1', 'ops', { drive_enabled: false, capabilities: ['vault', 'browser'], model: 'anthropic/claude-x' });
    expect(calls.map((c) => [c.key, c.body])).toEqual([
      ['POST /workspaces/p1/bots', { name: 'Ops', color: '#1f6feb', model: null }],
      ['PATCH /workspaces/p1/bots/ops', { drive_enabled: false, capabilities: ['vault', 'browser'], model: 'anthropic/claude-x' }],
    ]);
  });
});

describe('project(id).bots', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown }> = {};
  beforeEach(() => {
    calls = [];
    serve(routes, calls);
  });

  test('every member binds the project id and calls its route', async () => {
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    routes['GET /workspaces/P1/bots'] = { status: 200, body: { bots: [] } };
    routes['POST /workspaces/P1/bots'] = { status: 201, body: BOT };
    routes['GET /workspaces/P1/bots/b1'] = { status: 200, body: BOT };
    routes['PATCH /workspaces/P1/bots/b1'] = { status: 200, body: BOT };
    routes['POST /workspaces/P1/bots/b1/archive'] = { status: 200, body: BOT };
    routes['POST /workspaces/P1/bots/b1/unarchive'] = { status: 200, body: BOT };
    routes['POST /workspaces/P1/bots/b1/chat'] = { status: 200, body: CHAT };
    routes['GET /workspaces/P1/bots/b1/runs'] = { status: 200, body: { runs: [] } };
    routes['GET /workspaces/P1/bots/b1/inbox?status=resolved'] = { status: 200, body: { items: [] } };
    routes['POST /workspaces/P1/bots/b1/inbox/i1/resolve'] = { status: 200, body: ITEM };
    routes['GET /workspaces/P1/bots/b1/channels'] = { status: 200, body: { channels: [] } };
    routes['PUT /workspaces/P1/bots/b1/channels/sp1'] = { status: 200, body: CHANNEL };
    routes['DELETE /workspaces/P1/bots/b1/channels/sp1'] = { status: 204, body: null };
    routes['GET /workspaces/P1/bots/b1/members'] = { status: 200, body: { members: [] } };
    routes['PUT /workspaces/P1/bots/b1/members/group/g1'] = { status: 200, body: MEMBER };
    routes['DELETE /workspaces/P1/bots/b1/members/group/g1'] = { status: 204, body: null };
    routes['POST /workspaces/P1/bots/b1/read'] = { status: 204, body: null };
    routes['GET /workspaces/P1/bot-runs'] = { status: 200, body: { runs: [] } };
    routes['GET /workspaces/P1/needs-you?bot=b1'] = { status: 200, body: { items: [], resolved_today: [], by_bot: {} } };
    const bots = kortix.project('P1').bots;
    await bots.list();
    await bots.create({ name: 'Ops' });
    await bots.get('b1');
    await bots.update('b1', { description: 'x' });
    routes['DELETE /workspaces/P1/bots/b1'] = { status: 200, body: { bot_id: 'b1', removed_triggers: ['daily'] } };
    expect(await bots.delete('b1')).toEqual({ bot_id: 'b1', removed_triggers: ['daily'] });
    await bots.archive('b1');
    await bots.unarchive('b1');
    expect((await bots.chat('b1')).session_id).toBe('s1');
    routes['POST /workspaces/P1/bots/b1/chat?threads=1'] = { status: 200, body: CHAT };
    await bots.chat('b1', { threads: true });
    await bots.runs('b1');
    await bots.inbox.list('b1', { status: 'resolved' });
    await bots.inbox.resolve('b1', 'i1', { answer: 'no' });
    await bots.channels.list('b1');
    await bots.channels.add('b1', 'sp1');
    await bots.channels.remove('b1', 'sp1');
    await bots.members.list('b1');
    await bots.members.add('b1', 'group', 'g1');
    await bots.members.remove('b1', 'group', 'g1');
    await bots.read('b1');
    await bots.allRuns();
    await kortix.project('P1').needsYou({ bot: 'b1' });
    expect(kortix.workspace('P1').bots.list).toBeFunction();
    expect(kortix.workspace('P1').needsYou).toBeFunction();
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/P1/bots',
      'POST /workspaces/P1/bots',
      'GET /workspaces/P1/bots/b1',
      'PATCH /workspaces/P1/bots/b1',
      'DELETE /workspaces/P1/bots/b1',
      'POST /workspaces/P1/bots/b1/archive',
      'POST /workspaces/P1/bots/b1/unarchive',
      'POST /workspaces/P1/bots/b1/chat',
      'POST /workspaces/P1/bots/b1/chat?threads=1',
      'GET /workspaces/P1/bots/b1/runs',
      'GET /workspaces/P1/bots/b1/inbox?status=resolved',
      'POST /workspaces/P1/bots/b1/inbox/i1/resolve',
      'GET /workspaces/P1/bots/b1/channels',
      'PUT /workspaces/P1/bots/b1/channels/sp1',
      'DELETE /workspaces/P1/bots/b1/channels/sp1',
      'GET /workspaces/P1/bots/b1/members',
      'PUT /workspaces/P1/bots/b1/members/group/g1',
      'DELETE /workspaces/P1/bots/b1/members/group/g1',
      'POST /workspaces/P1/bots/b1/read',
      'GET /workspaces/P1/bot-runs',
      'GET /workspaces/P1/needs-you?bot=b1',
    ]);
  });
});

describe('bot tasks', () => {
  const TASK: BotTask = {
    kind: 'task',
    task_id: '6f1c1b1e-1111-4111-8111-111111111111',
    bot_id: 'b1',
    title: 'Draft the weekly update',
    brief: '',
    state: 'started',
    origin: 'person',
    status: 'working',
    session_id: 's9',
    run_id: 'r9',
    current_step: null,
    steps: [],
    summary: null,
    next_at: null,
    created_at: '2026-12-11T10:00:00Z',
    updated_at: '2026-12-11T10:00:00Z',
    started_at: '2026-12-11T10:00:00Z',
    done_at: null,
    archived_at: null,
  };
  const DETAIL: BotTaskDetail = { ...TASK, report: null, outputs: [], reminders: [], open_ask_ids: [] };
  const COUNTS: BotTaskCounts = { needs_you: 0, ready: 1, working: 1, scheduled: 0 };

  test('list reads /bot-tasks with the bot, view and limit it is given, and nothing else', async () => {
    const calls: Call[] = [];
    const list: BotTaskListResponse = { tasks: [TASK], counts: COUNTS };
    serve(
      {
        'GET /workspaces/P1/bot-tasks': { status: 200, body: list },
        'GET /workspaces/P1/bot-tasks?bot=b1&view=done&limit=50': { status: 200, body: list },
      },
      calls,
    );
    expect(await listBotTasks('P1')).toEqual(list);
    expect(await listBotTasks('P1', { bot: 'b1', view: 'done', limit: 50 })).toEqual(list);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/P1/bot-tasks', 'GET /workspaces/P1/bot-tasks?bot=b1&view=done&limit=50']);
  });

  test('get, create and update hit their routes and send the body as given', async () => {
    const calls: Call[] = [];
    serve(
      {
        [`GET /workspaces/P1/bot-tasks/${TASK.task_id}`]: { status: 200, body: DETAIL },
        'POST /workspaces/P1/bots/b1/tasks': { status: 201, body: TASK },
        [`PATCH /workspaces/P1/bot-tasks/${TASK.task_id}`]: { status: 200, body: { ...TASK, state: 'done', status: 'done' } },
      },
      calls,
    );
    expect(await getBotTask('P1', TASK.task_id)).toEqual(DETAIL);
    expect(await createBotTask('P1', 'b1', { task_id: TASK.task_id, title: TASK.title })).toEqual(TASK);
    expect((await updateBotTask('P1', TASK.task_id, { state: 'done' })).status).toBe('done');
    expect(calls).toEqual([
      { key: `GET /workspaces/P1/bot-tasks/${TASK.task_id}`, body: null },
      { key: 'POST /workspaces/P1/bots/b1/tasks', body: { task_id: TASK.task_id, title: TASK.title } },
      { key: `PATCH /workspaces/P1/bot-tasks/${TASK.task_id}`, body: { state: 'done' } },
    ]);
  });

  test('a refusal rejects with an ApiError that keeps the status and the code', async () => {
    serve({ 'POST /workspaces/P1/bots/b1/tasks': { status: 409, body: { error: 'bot_task_exists', message: 'Another chat holds this task.' } } }, []);
    const error = await createBotTask('P1', 'b1', { task_id: TASK.task_id, title: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    serve({}, []);
    const missing = await getBotTask('P1', 'nope').catch((e: unknown) => e);
    expect((missing as ApiError).status).toBe(404);
  });

  test('a "." or ".." id is refused before any request', async () => {
    const calls: Call[] = [];
    serve({}, calls);
    await expect(getBotTask('P1', '..')).rejects.toThrow('task id');
    await expect(updateBotTask('P1', '.', { state: 'done' })).rejects.toThrow('task id');
    await expect(createBotTask('P1', '..', { task_id: TASK.task_id, title: 'x' })).rejects.toThrow('bot id');
    expect(calls).toEqual([]);
  });

  test('view suggested lists the suggestions, and the counts carry how many there are', async () => {
    const calls: Call[] = [];
    const suggestion: BotTask = { ...TASK, state: 'suggested', origin: 'suggestion', status: 'suggested', session_id: null, run_id: null, started_at: null };
    const list: BotTaskListResponse = { tasks: [suggestion], counts: { ...COUNTS, suggested: 1 } };
    serve({ 'GET /workspaces/P1/bot-tasks?bot=b1&view=suggested': { status: 200, body: list } }, calls);
    const read = await listBotTasks('P1', { bot: 'b1', view: 'suggested' });
    expect(read.tasks[0]).toMatchObject({ status: 'suggested', origin: 'suggestion', session_id: null });
    expect(read.counts.suggested).toBe(1);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/P1/bot-tasks?bot=b1&view=suggested']);
  });

  test('requestBotSuggestions posts to the Bot with an empty body; a refusal keeps its status', async () => {
    const calls: Call[] = [];
    serve({ 'POST /workspaces/P1/bots/b1/suggestions': { status: 202, body: { requested: true, apps: ['Synthetic Tracker'] } } }, calls);
    expect(await requestBotSuggestions('P1', 'b1')).toEqual({ requested: true, apps: ['Synthetic Tracker'] });
    expect(calls).toEqual([{ key: 'POST /workspaces/P1/bots/b1/suggestions', body: {} }]);
    // No connected app: 200, and nothing is queued.
    serve({ 'POST /workspaces/P1/bots/b1/suggestions': { status: 200, body: { requested: false, apps: [] } } }, []);
    expect(await requestBotSuggestions('P1', 'b1')).toEqual({ requested: false, apps: [] });
    serve({ 'POST /workspaces/P1/bots/b1/suggestions': { status: 409, body: { error: 'This chat holds 10 suggestions.', code: 'bot_suggestion_limit' } } }, []);
    const error = await requestBotSuggestions('P1', 'b1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    await expect(requestBotSuggestions('P1', '..')).rejects.toThrow('bot id');
  });

  test('the facade replaces the tabs as workspace(id).bots.setTabs', async () => {
    const calls: Call[] = [];
    const tabs: BotTab[] = [{ id: 'g1', title: 'Ship', kind: 'goal', ref: 'g1' }];
    serve({ 'PUT /workspaces/P1/bots/b1/tabs': { status: 200, body: { bot_id: 'b1', tabs, can_edit: true } } }, calls);
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(await kortix.workspace('P1').bots.setTabs('b1', tabs)).toEqual({ bot_id: 'b1', tabs, can_edit: true });
    expect(calls.map((c) => c.key)).toEqual(['PUT /workspaces/P1/bots/b1/tabs']);
  });

  test('the facade asks for suggestions as project(id).bots.tasks.requestSuggestions', async () => {
    const calls: Call[] = [];
    serve({ 'POST /workspaces/P1/bots/b1/suggestions': { status: 202, body: { requested: true, apps: [] } } }, calls);
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(await kortix.project('P1').bots.tasks.requestSuggestions('b1')).toEqual({ requested: true, apps: [] });
    expect(calls.map((c) => c.key)).toEqual(['POST /workspaces/P1/bots/b1/suggestions']);
  });

  test('the facade reaches the four routes as project(id).bots.tasks', async () => {
    const calls: Call[] = [];
    serve(
      {
        'GET /workspaces/P1/bot-tasks?view=scheduled': { status: 200, body: { tasks: [], counts: COUNTS } },
        [`GET /workspaces/P1/bot-tasks/${TASK.task_id}`]: { status: 200, body: DETAIL },
        'POST /workspaces/P1/bots/b1/tasks': { status: 201, body: TASK },
        [`PATCH /workspaces/P1/bot-tasks/${TASK.task_id}`]: { status: 200, body: TASK },
      },
      calls,
    );
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    const tasks = kortix.project('P1').bots.tasks;
    await tasks.list({ view: 'scheduled' });
    await tasks.get(TASK.task_id);
    await tasks.create('b1', { task_id: TASK.task_id, title: 'x' });
    await tasks.update(TASK.task_id, { title: 'y' });
    expect(calls.map((c) => c.key)).toEqual([
      'GET /workspaces/P1/bot-tasks?view=scheduled',
      `GET /workspaces/P1/bot-tasks/${TASK.task_id}`,
      'POST /workspaces/P1/bots/b1/tasks',
      `PATCH /workspaces/P1/bot-tasks/${TASK.task_id}`,
    ]);
  });
});

describe('bot messages (the stored DM)', () => {
  const PERSON: BotMessage = {
    message_id: '7a1c1b1e-1111-4111-8111-111111111111',
    chat_id: '7a1c1b1e-2222-4222-8222-222222222222',
    seq: 41,
    author: 'person',
    user_id: '7a1c1b1e-3333-4333-8333-333333333333',
    session_id: 's1',
    run_id: null,
    task_id: null,
    text: 'Draft the weekly update',
    files: [],
    source: 'person',
    created_at: '2026-12-11T10:00:00Z',
  };
  const AGENT: BotMessage = {
    ...PERSON,
    message_id: '7a1c1b1e-4444-4444-8444-444444444444',
    seq: 42,
    author: 'agent',
    user_id: null,
    text: 'Done: /drives/agent/weekly.md',
    files: [{ path: '/drives/agent/weekly.md', kind: 'file' }],
    source: 'auto',
    created_at: '2026-12-11T10:01:00Z',
  };
  const PAGE: BotMessagesResponse = { messages: [PERSON, AGENT], has_more: true };

  test('the newest page GETs /bots/:botId/messages with no query, and the page comes back as the server sent it', async () => {
    const calls: Call[] = [];
    serve({ 'GET /workspaces/P1/bots/b1/messages': { status: 200, body: PAGE } }, calls);
    expect(await listBotMessages('P1', 'b1')).toEqual(PAGE);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/P1/bots/b1/messages']);
  });

  test('before, limit and q go out as query values, in that order, and only when given', async () => {
    const calls: Call[] = [];
    serve(
      {
        'GET /workspaces/P1/bots/b1/messages?before=41&limit=50': { status: 200, body: { messages: [], has_more: false } },
        'GET /workspaces/P1/bots/b1/messages?q=weekly+update': { status: 200, body: { messages: [AGENT], has_more: false } },
      },
      calls,
    );
    expect((await listBotMessages('P1', 'b1', { before: 41, limit: 50 })).has_more).toBe(false);
    expect((await listBotMessages('P1', 'b1', { q: 'weekly update' })).messages).toEqual([AGENT]);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/P1/bots/b1/messages?before=41&limit=50', 'GET /workspaces/P1/bots/b1/messages?q=weekly+update']);
  });

  test('a refusal rejects with the ApiError and its code (404 bot_not_found: flag off or no chat)', async () => {
    serve({ 'GET /workspaces/P1/bots/b1/messages': { status: 404, body: { error: 'Not found', code: 'bot_not_found' } } }, []);
    const error = await listBotMessages('P1', 'b1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect((error as ApiError).code).toBe('bot_not_found');
  });

  test('a "." or ".." id is refused before any request', async () => {
    const calls: Call[] = [];
    serve({}, calls);
    await expect(listBotMessages('P1', '..')).rejects.toThrow('bot id');
    await expect(listBotMessages('.', 'b1')).rejects.toThrow('workspace id');
    expect(calls).toEqual([]);
  });

  test('the facade reaches the route as project(id).bots.messages', async () => {
    const calls: Call[] = [];
    serve({ 'GET /workspaces/P1/bots/b1/messages?before=41': { status: 200, body: PAGE } }, calls);
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(await kortix.project('P1').bots.messages('b1', { before: 41 })).toEqual(PAGE);
    expect(calls.map((c) => c.key)).toEqual(['GET /workspaces/P1/bots/b1/messages?before=41']);
  });
  test('thread_root_id reads one thread: it goes out as a query value after the others', async () => {
    const calls: Call[] = [];
    const root = PERSON.message_id;
    serve({ [`GET /workspaces/P1/bots/b1/messages?limit=50&thread_root_id=${root}`]: { status: 200, body: { messages: [PERSON], has_more: false } } }, calls);
    expect((await listBotMessages('P1', 'b1', { limit: 50, thread_root_id: root })).messages).toEqual([PERSON]);
    expect(calls.map((c) => c.key)).toEqual([`GET /workspaces/P1/bots/b1/messages?limit=50&thread_root_id=${root}`]);
  });
});

describe('sendBotMessage (a person message to the chat)', () => {
  const ROOT = '7a1c1b1e-5555-4555-8555-555555555555';
  const SENT: BotMessage = {
    message_id: '7a1c1b1e-6666-4666-8666-666666666666',
    chat_id: '7a1c1b1e-2222-4222-8222-222222222222',
    seq: 43,
    author: 'person',
    user_id: '7a1c1b1e-3333-4333-8333-333333333333',
    session_id: null,
    run_id: null,
    task_id: null,
    thread_root_id: ROOT,
    text: 'And the slides?',
    files: [{ path: '/workspace/deck.pdf', kind: 'file' }],
    source: 'person',
    created_at: '2026-12-11T10:02:00Z',
  };

  test('POSTs the body to /bots/:botId/messages and resolves the stored message (201, or 200 on a retried id)', async () => {
    const calls: Call[] = [];
    serve({ 'POST /workspaces/P1/bots/b1/messages': { status: 201, body: { message: SENT } } }, calls);
    const input = { message_id: SENT.message_id, text: 'And the slides?', files: [{ path: '/workspace/deck.pdf' }], thread_root_id: ROOT };
    expect(await sendBotMessage('P1', 'b1', input)).toEqual(SENT);
    expect(calls).toEqual([{ key: 'POST /workspaces/P1/bots/b1/messages', body: input }]);
    serve({ 'POST /workspaces/P1/bots/b1/messages': { status: 200, body: { message: SENT } } }, []);
    expect(await sendBotMessage('P1', 'b1', input)).toEqual(SENT);
  });

  test('a refusal rejects with the ApiError and its code (429 bot_thread_limit, 409 message_id_conflict)', async () => {
    for (const [status, code] of [
      [429, 'bot_thread_limit'],
      [409, 'message_id_conflict'],
    ] as const) {
      serve({ 'POST /workspaces/P1/bots/b1/messages': { status, body: { error: 'Refused', code } } }, []);
      const error = await sendBotMessage('P1', 'b1', { message_id: SENT.message_id, text: 'Hi' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(status);
      expect((error as ApiError).code).toBe(code);
    }
  });

  test('a "." or ".." id is refused before any request', async () => {
    const calls: Call[] = [];
    serve({}, calls);
    await expect(sendBotMessage('P1', '..', { message_id: SENT.message_id, text: 'Hi' })).rejects.toThrow('bot id');
    expect(calls).toEqual([]);
  });

  test('the facade reaches the route as project(id).bots.send', async () => {
    const calls: Call[] = [];
    serve({ 'POST /workspaces/P1/bots/b1/messages': { status: 201, body: { message: SENT } } }, calls);
    const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    expect(await kortix.project('P1').bots.send('b1', { message_id: SENT.message_id, text: 'Hi' })).toEqual(SENT);
    expect(calls).toEqual([{ key: 'POST /workspaces/P1/bots/b1/messages', body: { message_id: SENT.message_id, text: 'Hi' } }]);
  });
});


test('agent review defaults and workflow overrides travel together', async () => {
  const calls: Call[] = [];
  const review_policy = {
    mode: 'human',
    workflows: { digest: { mode: 'agent', reviewer: 'editor', instructions: 'Check the date.' } },
  } as const;
  serve({ 'PATCH /workspaces/p1/bots/b1': { status: 200, body: { ...BOT, review_policy } } }, calls);
  const agent = await updateBot('p1', 'b1', { review_policy });
  expect(agent.review_policy).toEqual(review_policy);
  expect(calls[0]?.body).toEqual({ review_policy });
});

test('a workflow override can leave the default merge policy untouched', async () => {
  const calls: Call[] = [];
  const review_policy = { workflows: { digest: { mode: 'human' } } } as const;
  serve({ 'PATCH /workspaces/p1/bots/b1': { status: 200, body: { ...BOT, review_policy } } }, calls);
  const agent = await updateBot('p1', 'b1', { review_policy });
  expect(agent.review_policy?.mode).toBeUndefined();
  expect(calls[0]?.body).toEqual({ review_policy });
});
