/**
 * `useBotThreadLiveReply`: the reply one thread's worker session writes now.
 * While the worker runs, the hook reads the worker's newest log page every
 * 2.5 s (`GET …/sessions/:sid/log?limit=40&live=1`) and derives the reply with
 * `botThreadLiveReplies`. When the worker stops, it stops reading and keeps
 * the last reply, idle, until the post that carries it lands.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { BotMessage } from '../core/rest/projects-client/bots';
import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type SessionLogMessage } from '../core/session-log/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { QueryClient, QueryClientProvider, environmentManager, notifyManager } = await import('@tanstack/react-query');
const { useBotThreadLiveReply } = await import('./use-bot-thread-live-reply');
const { configureKortix } = await import('../core/http/config');

notifyManager.setScheduler((callback) => queueMicrotask(callback));
environmentManager.setIsServer(() => false);

const WORKER = 'kses_worker';
const ROOT = '00000000-0000-4000-8000-000000000001';
const LOG_URL = `http://test.local/workspaces/P1/sessions/${WORKER}/log?limit=40&live=1`;

function logMessage(id: string, role: SessionLogMessage['role'], text: string, status: SessionLogMessage['status'], at: string): SessionLogMessage {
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
    created_at: at,
    completed_at: null,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks: [{ type: 'text', id: `${id}_t`, text }],
  };
}

function page(messages: SessionLogMessage[]) {
  return { session: {}, generation: 1, threads: [], thread_id: 'root', messages, has_more: false };
}

let log: SessionLogMessage[] = [];
let calls: string[] = [];
beforeEach(() => {
  log = [];
  calls = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = (async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url !== LOG_URL) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(page(log)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  jest.useRealTimers();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

type Args = Parameters<typeof useBotThreadLiveReply>;
type Reply = ReturnType<typeof useBotThreadLiveReply>;
async function mount(initial: Args) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const seen: Reply[] = [];
  let args = initial;
  function Probe() {
    seen.push(useBotThreadLiveReply(...args));
    return null;
  }
  const tree = () => React.createElement(QueryClientProvider, { client }, React.createElement(Probe));
  await act(async () => {
    renderer = create(tree());
  });
  await flush();
  return {
    last: () => seen[seen.length - 1]!,
    rerender: async (next: Args) => {
      args = next;
      await act(async () => renderer!.update(tree()));
      await flush();
    },
  };
}

const prompt = logMessage('m_user', 'user', 'Draft the weekly update', 'complete', '2026-12-11T10:00:00Z');

describe('useBotThreadLiveReply', () => {
  test("reads the worker's newest log page every 2.5 s while enabled and returns the reply it writes, with its thread", async () => {
    jest.useFakeTimers();
    log = [prompt, logMessage('m_answer', 'assistant', 'Here', 'streaming', '2026-12-11T10:00:05Z')];
    const { last } = await mount(['P1', WORKER, { enabled: true, threadRootId: ROOT }]);
    expect(calls).toEqual([LOG_URL]);
    expect(last()).toMatchObject({ threadRootId: ROOT, sessionId: WORKER, messageId: 'm_answer', text: 'Here', streaming: true, postedAs: null });

    log = [prompt, logMessage('m_answer', 'assistant', 'Here is the draft', 'streaming', '2026-12-11T10:00:05Z')];
    await act(async () => {
      jest.advanceTimersByTime(2_500);
    });
    await flush();
    expect(calls).toEqual([LOG_URL, LOG_URL]);
    expect(last()?.text).toBe('Here is the draft');
  });

  test('reads nothing and returns null without ids or while disabled with no log held', async () => {
    const off = await mount(['P1', null, { enabled: true }]);
    expect(off.last()).toBeNull();
    await act(async () => renderer?.unmount());
    const disabled = await mount(['P1', WORKER, { enabled: false }]);
    expect(disabled.last()).toBeNull();
    expect(calls).toEqual([]);
  });

  test('stops reading when the worker stops, keeps the last reply idle, and names the post that carries it once it lands', async () => {
    jest.useFakeTimers();
    log = [prompt, logMessage('m_answer', 'assistant', 'Here is the draft', 'complete', '2026-12-11T10:00:05Z')];
    const view = await mount(['P1', WORKER, { enabled: true, threadRootId: ROOT }]);
    expect(view.last()?.text).toBe('Here is the draft');

    await view.rerender(['P1', WORKER, { enabled: false, threadRootId: ROOT }]);
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    await flush();
    expect(calls).toEqual([LOG_URL]);
    expect(view.last()).toMatchObject({ text: 'Here is the draft', streaming: false, postedAs: null });

    const post: BotMessage = {
      message_id: '00000000-0000-4000-8000-000000000009',
      chat_id: '00000000-0000-4000-8000-ffffffffffff',
      seq: 2,
      author: 'agent',
      user_id: null,
      session_id: WORKER,
      run_id: null,
      task_id: null,
      text: 'Here is the draft',
      files: [],
      source: 'auto',
      created_at: '2026-12-11T10:00:30Z',
      thread_root_id: ROOT,
    };
    await view.rerender(['P1', WORKER, { enabled: false, threadRootId: ROOT, messages: [post] }]);
    expect(view.last()?.postedAs).toBe(post.message_id);
  });
});
