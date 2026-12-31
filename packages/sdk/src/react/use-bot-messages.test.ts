/**
 * `useBotMessages`: the stored DM of the caller's chat with a Bot. Pages are
 * read newest first and come back oldest first, each message once. The chat
 * session's own log tells the hook when the DM may hold something new: a
 * delivered prompt, a finished tool call (a `kortix board post`), a turn that
 * settles. A streamed word never re-reads it.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { BotChat, BotMessage, BotMessagesResponse } from '../core/rest/projects-client/bots';
import { EMPTY_SESSION_LOG_STATE, type SessionLogState } from '../core/session-log/store';
import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type SessionLogBlock, type SessionLogMessage } from '../core/session-log/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { QueryClient, QueryClientProvider, environmentManager, notifyManager, onlineManager } = await import('@tanstack/react-query');
const { useBotMessages, useSendBotMessage } = await import('./use-bot-messages');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');
const { useSyncStore } = await import('../browser/stores/sync-store');

// React Query flushes its notifications on a 0 ms timer; with a fake clock they run as microtasks instead.
notifyManager.setScheduler((callback) => queueMicrotask(callback));
// bun has no `window`, so React Query would take this for a server and schedule no refetch interval.
environmentManager.setIsServer(() => false);

const CHAT = 'kses_chat';
const base = 'http://test.local/workspaces/P1/bots/b1/messages';

function row(seq: number, extra: Partial<BotMessage> = {}): BotMessage {
  return {
    message_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: '00000000-0000-4000-8000-ffffffffffff',
    seq,
    author: seq % 2 ? 'person' : 'agent',
    user_id: null,
    session_id: CHAT,
    run_id: null,
    task_id: null,
    text: `message ${seq}`,
    files: [],
    source: seq % 2 ? 'person' : 'auto',
    created_at: new Date(Date.parse('2026-12-11T10:00:00Z') + seq * 60_000).toISOString(),
    ...extra,
  };
}

let pages: Record<string, BotMessagesResponse> = {};
let calls: string[] = [];
/** POST answers by url; each call's body is kept in `posted`. */
let postAnswers: Record<string, () => Promise<Response>> = {};
let posted: unknown[] = [];
beforeEach(() => {
  pages = {};
  calls = [];
  postAnswers = {};
  posted = [];
  useSyncStore.getState().reset();
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    const url = request ? request.url : String(input);
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method === 'POST') {
      calls.push(`POST ${url}`);
      const raw = init?.body != null ? await new Response(init.body as BodyInit).text() : request ? await request.clone().text() : '';
      posted.push(raw ? JSON.parse(raw) : null);
      const answer = postAnswers[url];
      if (answer) return answer();
      return new Response(JSON.stringify({ error: 'bot_not_found', message: 'Not found.' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    calls.push(url);
    const body = pages[url];
    if (!body) return new Response(JSON.stringify({ error: 'bot_not_found', message: 'Not found.' }), { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  onlineManager.setOnline(true);
  await act(async () => renderer?.unmount());
  renderer = null;
  jest.useRealTimers();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

type View = ReturnType<typeof useBotMessages>;
async function mount(args: Parameters<typeof useBotMessages>, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const seen: View[] = [];
  function Probe() {
    seen.push(useBotMessages(...args));
    return null;
  }
  await act(async () => {
    renderer = create(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
  });
  await flush();
  return { seen, client, last: () => seen[seen.length - 1]! };
}

function message(id: string, role: SessionLogMessage['role'], blocks: SessionLogBlock[], status: SessionLogMessage['status'] = 'complete'): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: SESSION_LOG_MINOR,
    message_id: id,
    thread_id: 'root',
    seq: 1,
    role,
    kind: 'turn',
    status,
    in_context: true,
    model: null,
    usage: null,
    finish: null,
    error: null,
    created_at: '2026-12-11T10:00:00Z',
    completed_at: null,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks,
  };
}

const text = (id: string, value: string): SessionLogBlock => ({ type: 'text', id, text: value });
const done = (id: string): SessionLogBlock =>
  ({ type: 'tool_call', id, call_id: id, name: 'bash', kind: 'shell', input: {}, status: 'complete', result: { content: [], is_error: false } }) as SessionLogBlock;

/** Put the chat session's root thread into the sync store, as its live stream would. */
function setLog(messages: SessionLogMessage[]) {
  const state: SessionLogState = {
    ...EMPTY_SESSION_LOG_STATE,
    session: { session_id: CHAT } as SessionLogState['session'],
    threads: { root: { thread_id: 'root', parent_thread_id: null } as SessionLogState['threads'][string] },
    messages: { root: messages },
  };
  act(() => {
    useSyncStore.setState((s) => ({ sessionLogs: { ...s.sessionLogs, [CHAT]: state } }));
  });
}

describe('useBotMessages', () => {
  test('reads the newest page first, then older ones by seq, and lists every message once, oldest first', async () => {
    pages[`${base}?limit=50`] = { messages: [row(3), row(4)], has_more: true };
    pages[`${base}?before=3&limit=50`] = { messages: [row(1), row(2), row(3)], has_more: false };
    const { last } = await mount(['P1', 'b1']);
    expect(last().messages.map((m) => m.seq)).toEqual([3, 4]);
    expect(last().hasOlder).toBe(true);
    expect(last().isLoading).toBe(false);
    await act(async () => {
      await last().loadOlder();
    });
    await flush();
    expect(last().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(last().hasOlder).toBe(false);
    expect(calls).toEqual([`${base}?limit=50`, `${base}?before=3&limit=50`]);
  });

  test('caches under qk.project.botMessages: inside the bots prefix, never under the Bot entry itself', async () => {
    pages[`${base}?limit=50`] = { messages: [], has_more: false };
    const { client, last } = await mount(['P1', 'b1']);
    const key = qk.project.botMessages('P1', 'b1');
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeDefined();
    const startsWith = (k: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => k[i] === segment);
    expect(startsWith(key, qk.project.bots('P1'))).toBe(true);
    expect(startsWith(key, qk.project.bot('P1', 'b1'))).toBe(false);
    expect(last().messages).toEqual([]);
  });

  test('reads nothing without ids (the host passes null while kortix_v2_ux is off) or when disabled', async () => {
    const off = await mount([null, 'b1']);
    expect(off.last().isLoading).toBe(false);
    expect(off.last().isPending).toBe(false);
    expect(off.last().messages).toEqual([]);
    await act(async () => renderer?.unmount());
    await mount(['P1', 'b1', { enabled: false }]);
    expect(calls).toEqual([]);
  });

  test('isPending stays true while offline with no cached pages so callers do not show an empty chat', async () => {
    onlineManager.setOnline(false);
    const { last } = await mount(['P1', 'b1']);
    expect(last().isLoading).toBe(false);
    expect(last().isPending).toBe(true);
    expect(calls).toEqual([]);
  });

  test("a refusal is the view's error, and it is not retried (404 bot_not_found)", async () => {
    const { last } = await mount(['P1', 'b1'], new QueryClient());
    expect(last().isError).toBe(true);
    expect(calls).toEqual([`${base}?limit=50`]);
  });

  test("the chat session's log re-reads the DM on a finished tool call or a settled turn, once more a moment later, and never on a streamed word", async () => {
    jest.useFakeTimers();
    pages[`${base}?limit=50`] = { messages: [row(1)], has_more: false };
    const prompt = message('m_user', 'user', [text('u1', 'Draft the weekly update')]);
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here')], 'streaming')]);
    await mount(['P1', 'b1', { sessionId: CHAT }]);
    expect(calls.length).toBe(1);

    // A streamed word: nothing new is stored.
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here is the draft')], 'streaming')]);
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    await flush();
    expect(calls.length).toBe(1);

    // A finished tool call (the agent posted): read again after a short pause, then once more.
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here is the draft'), done('c1')], 'streaming')]);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    await flush();
    expect(calls.length).toBe(2);
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await flush();
    expect(calls.length).toBe(3);

    // The turn settles: the turn-end post is read the same way.
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here is the draft'), done('c1')], 'complete')]);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    await flush();
    expect(calls.length).toBe(4);
  });

  test('live: the DM re-reads every 5 s while the chat or one of its tasks works', async () => {
    jest.useFakeTimers();
    pages[`${base}?limit=50`] = { messages: [row(1)], has_more: false };
    await mount(['P1', 'b1', { live: true }]);
    expect(calls.length).toBe(1);
    await act(async () => {
      jest.advanceTimersByTime(5_100);
    });
    await flush();
    expect(calls.length).toBe(2);
  });
});

describe('useBotMessages: threads and workers', () => {
  const ROOT = '00000000-0000-4000-8000-0000000000a1';

  test('threadRootId reads one thread under its own key, inside the DM key, apart from the whole DM', async () => {
    pages[`${base}?limit=50&thread_root_id=${ROOT}`] = { messages: [row(1, { message_id: ROOT }), row(2, { thread_root_id: ROOT })], has_more: false };
    const { client, last } = await mount(['P1', 'b1', { threadRootId: ROOT }]);
    expect(last().messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(calls).toEqual([`${base}?limit=50&thread_root_id=${ROOT}`]);
    const key = qk.project.botThreadMessages('P1', 'b1', ROOT);
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeDefined();
    expect(qk.project.botMessages('P1', 'b1').every((segment, i) => key[i] === segment)).toBe(true);
    expect(client.getQueryCache().find({ queryKey: qk.project.botMessages('P1', 'b1'), exact: true })).toBeUndefined();
  });

  test("sessionIds: a change in any worker's log re-reads the DM, like the chat session's", async () => {
    jest.useFakeTimers();
    pages[`${base}?limit=50`] = { messages: [row(1)], has_more: false };
    const prompt = message('m_user', 'user', [text('u1', 'Draft it')]);
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here')], 'streaming')]);
    await mount(['P1', 'b1', { sessionIds: ['kses_other', CHAT] }]);
    expect(calls.length).toBe(1);
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here'), done('c1')], 'streaming')]);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    await flush();
    expect(calls.length).toBe(2);
  });
});

describe('useSendBotMessage', () => {
  const ROOT = '00000000-0000-4000-8000-0000000000a1';
  const CHAT_ID = '00000000-0000-4000-8000-ffffffffffff';
  const sendUrl = 'http://test.local/workspaces/P1/bots/b1/messages';

  type Send = ReturnType<typeof useSendBotMessage>;
  async function mountBoth(args: Parameters<typeof useBotMessages>, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
    const views: View[] = [];
    let send: Send | null = null;
    function Probe() {
      views.push(useBotMessages(...args));
      send = useSendBotMessage('P1', 'b1');
      return null;
    }
    await act(async () => {
      renderer = create(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
    });
    await flush();
    return { client, last: () => views[views.length - 1]!, send: () => send! };
  }

  function deferred() {
    let resolve!: (r: Response) => void;
    const promise = new Promise<Response>((r) => (resolve = r));
    return { promise, resolve };
  }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  test("the person's message shows at once, keyed by its message_id, and the stored one replaces it", async () => {
    pages[`${base}?limit=50`] = { messages: [row(1), row(2)], has_more: false };
    const gate = deferred();
    postAnswers[sendUrl] = () => gate.promise;
    const { last, send } = await mountBoth(['P1', 'b1']);

    let pending!: Promise<BotMessage>;
    await act(async () => {
      pending = send().mutateAsync({ text: 'Make the slides', files: [{ path: '/workspace/a.png' }] });
    });
    await flush();
    const draft = last().messages.at(-1)!;
    expect(last().messages.length).toBe(3);
    expect(draft).toMatchObject({ author: 'person', source: 'person', text: 'Make the slides', chat_id: CHAT_ID, thread_root_id: null, files: [{ path: '/workspace/a.png', kind: 'file' }] });
    expect(draft.message_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(posted).toEqual([{ message_id: draft.message_id, text: 'Make the slides', files: [{ path: '/workspace/a.png' }] }]);

    const stored = row(3, { message_id: draft.message_id, author: 'person', source: 'person', text: 'Make the slides', thread_root_id: null });
    pages[`${base}?limit=50`] = { messages: [row(1), row(2), stored], has_more: false };
    await act(async () => {
      gate.resolve(json(201, { message: stored }));
      await pending;
    });
    await flush();
    expect(last().messages.map((m) => [m.message_id, m.seq])).toEqual([
      [row(1).message_id, 1],
      [row(2).message_id, 2],
      [draft.message_id, 3],
    ]);
  });

  test('a reply joins the whole DM and its thread; on settle the DM, every thread and the chat read again', async () => {
    pages[`${base}?limit=50`] = { messages: [row(1, { message_id: ROOT })], has_more: false };
    pages[`${base}?limit=50&thread_root_id=${ROOT}`] = { messages: [row(1, { message_id: ROOT })], has_more: false };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const chat: BotChat = { bot_id: 'b1', session_id: '', generation: 1, previous_session_ids: [], member_count: 1, chat_id: CHAT_ID, workers: [] };
    client.setQueryData(qk.project.botChat('P1', 'b1'), chat);
    const gate = deferred();
    postAnswers[sendUrl] = () => gate.promise;
    const { last, send } = await mountBoth(['P1', 'b1', { threadRootId: ROOT }], client);
    // The whole DM is cached too (another view of the chat holds it).
    await act(async () => {
      await client.prefetchInfiniteQuery({
        queryKey: qk.project.botMessages('P1', 'b1'),
        queryFn: async () => (await fetch(`${base}?limit=50`)).json(),
        initialPageParam: undefined,
      });
    });
    calls = [];

    let pending!: Promise<BotMessage>;
    await act(async () => {
      pending = send().mutateAsync({ text: 'And the deck?', thread_root_id: ROOT });
    });
    await flush();
    expect(last().messages.map((m) => m.text)).toEqual(['message 1', 'And the deck?']);
    const whole = client.getQueryData<{ pages: BotMessagesResponse[] }>(qk.project.botMessages('P1', 'b1'));
    expect(whole?.pages[0]?.messages.map((m) => m.thread_root_id ?? null)).toEqual([null, ROOT]);
    expect(posted).toEqual([{ message_id: last().messages[1]!.message_id, text: 'And the deck?', thread_root_id: ROOT }]);

    const chatQuery = () => client.getQueryCache().find({ queryKey: qk.project.botChat('P1', 'b1'), exact: true })!;
    expect(chatQuery().state.isInvalidated).toBe(false);
    await act(async () => {
      gate.resolve(json(201, { message: row(2, { message_id: last().messages[1]!.message_id, thread_root_id: ROOT, text: 'And the deck?' }) }));
      await pending;
    });
    await flush();
    expect(chatQuery().state.isInvalidated).toBe(true);
    expect(calls).toContain(`${base}?limit=50&thread_root_id=${ROOT}`);
  });

  test("continue_thread goes out with the send, and the stored message, filed in the chat's last thread, replaces its row in place", async () => {
    pages[`${base}?limit=50`] = { messages: [row(1, { message_id: ROOT }), row(2, { thread_root_id: ROOT })], has_more: false };
    const gate = deferred();
    postAnswers[sendUrl] = () => gate.promise;
    const { last, send } = await mountBoth(['P1', 'b1']);

    let pending!: Promise<BotMessage>;
    await act(async () => {
      pending = send().mutateAsync({ text: 'And one more thing', continue_thread: true });
    });
    await flush();
    const draft = last().messages.at(-1)!;
    // The server says where it goes: until it answers, the row names no thread.
    expect(draft).toMatchObject({ text: 'And one more thing', thread_root_id: null, seq: 3 });
    expect(posted).toEqual([{ message_id: draft.message_id, text: 'And one more thing', continue_thread: true }]);

    const stored = row(3, { message_id: draft.message_id, author: 'person', source: 'person', text: 'And one more thing', thread_root_id: ROOT });
    pages[`${base}?limit=50`] = { messages: [row(1, { message_id: ROOT }), row(2, { thread_root_id: ROOT }), stored], has_more: false };
    await act(async () => {
      gate.resolve(json(201, { message: stored }));
      await pending;
    });
    await flush();
    expect(last().messages.map((m) => [m.message_id, m.seq, m.thread_root_id ?? null])).toEqual([
      [ROOT, 1, null],
      [row(2).message_id, 2, ROOT],
      [draft.message_id, 3, ROOT],
    ]);
  });

  test('a send with no continue_thread sends no such field', async () => {
    pages[`${base}?limit=50`] = { messages: [], has_more: false };
    postAnswers[sendUrl] = async () => json(201, { message: row(1) });
    const { send } = await mountBoth(['P1', 'b1']);
    await act(async () => {
      await send().mutateAsync({ text: 'Hello', continue_thread: false });
    });
    expect(posted).toEqual([{ message_id: expect.any(String), text: 'Hello' }]);
  });

  test('a refusal takes the message back out and rejects with the ApiError (429 bot_thread_limit)', async () => {
    pages[`${base}?limit=50`] = { messages: [row(1)], has_more: false };
    postAnswers[sendUrl] = async () => json(429, { error: 'Too many threads', code: 'bot_thread_limit' });
    const { last, send } = await mountBoth(['P1', 'b1']);
    let error: unknown;
    await act(async () => {
      error = await send()
        .mutateAsync({ text: 'One more' })
        .catch((e: unknown) => e);
    });
    await flush();
    expect((error as { status?: number }).status).toBe(429);
    expect((error as { code?: string }).code).toBe('bot_thread_limit');
    expect(last().messages.map((m) => m.seq)).toEqual([1]);
  });

  test('a retry of the same draft object sends the same message_id', async () => {
    pages[`${base}?limit=50`] = { messages: [], has_more: false };
    postAnswers[sendUrl] = async () => json(503, { error: 'Unavailable' });
    const { send } = await mountBoth(['P1', 'b1']);
    const draft: { text: string; message_id?: string } = { text: 'Hello' };
    await act(async () => {
      await send().mutateAsync(draft).catch(() => {});
    });
    await act(async () => {
      await send().mutateAsync(draft).catch(() => {});
    });
    const ids = (posted as { message_id: string }[]).map((b) => b.message_id);
    expect(ids.length).toBe(2);
    expect(ids[0]).toBe(ids[1]!);
    expect(draft.message_id).toBe(ids[0]!);
  });
});
