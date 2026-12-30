/**
 * `useBotChatDrafts`: the chat messages an agent's sessions write now. One
 * event stream per session, open while the session is named; a draft shows
 * until its stored message lands, its post fails, or its session goes away.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { BotChatDrafts } from '../core/bots/chat-drafts';
import type { BotMessage } from '../core/rest/projects-client/bots';
import type { RuntimeEventMessage } from '../core/runtime/runtime-rest-client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { useBotChatDrafts } = await import('./use-bot-chat-drafts');
const { configureKortix } = await import('../core/http/config');
const { __resetSessionControlStreamsForTests } = await import('../core/session/control-stream');

interface Connection {
  session: string;
  open: boolean;
  draft: (state: string, text: string, id?: string) => void;
  event: (type: string, payload?: unknown) => void;
  audit: (pending: number) => void;
}
let connections: Connection[] = [];
let seq = 0;

beforeEach(() => {
  connections = [];
  configureKortix({
    backendUrl: 'http://backend.test/v1',
    getToken: async () => 'tok',
    eventStreamTransport: async function* (request) {
      const pending: RuntimeEventMessage[] = [];
      let wake: () => void = () => {};
      const connection: Connection = {
        session: /sessions\/([^/]+)\//.exec(request.url)![1]!,
        open: true,
        draft: (state, text, id = 'd1') => {
          pending.push({ data: JSON.stringify({ channel: 'runtime', epoch: 'e', seq: ++seq, type: 'kortix.chat.draft', payload: { draft_id: id, state, text } }) });
          wake();
        },
        event: (type, payload = {}) => {
          pending.push({ data: JSON.stringify({ channel: 'runtime', epoch: 'e', seq: ++seq, type, payload }) });
          wake();
        },
        audit: (pendingApprovals) => {
          pending.push({ data: JSON.stringify({ channel: 'control', cepoch: 'c', cseq: ++seq, at: seq, type: 'kortix.control.audit', payload: { pending: pendingApprovals } }) });
          wake();
        },
      };
      connections.push(connection);
      request.signal.addEventListener('abort', () => {
        connection.open = false;
        wake();
      });
      while (connection.open) {
        if (pending.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        else yield pending.shift()!;
      }
    },
  });
});

let renderer: ReactTestRenderer | null = null;
let view: BotChatDrafts;
let posted = 0;
let asked = 0;
function Probe({ sessions, messages }: { sessions: string[]; messages: BotMessage[] }) {
  view = useBotChatDrafts('p1', sessions, { messages, onPosted: () => (posted += 1), onAsked: () => (asked += 1) });
  return null;
}
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
async function show(sessions: string[], messages: BotMessage[] = []) {
  const element = React.createElement(Probe, { sessions, messages });
  await act(async () => {
    if (renderer) renderer.update(element);
    else renderer = create(element);
  });
  await settle();
}
const live = () => connections.filter((connection) => connection.open).map((connection) => connection.session);
const post = (id: string, text: string) => ({ message_id: id, seq: 1, author: 'agent', source: 'cli', session_id: 's1', thread_root_id: 'r1', text, created_at: '2026-12-23T10:00:00.000Z' }) as BotMessage;

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  posted = 0;
  asked = 0;
  __resetSessionControlStreamsForTests();
});

test('a draft grows, is read again once it is sent, and its message takes its place', async () => {
  await show(['s1']);
  expect(live()).toEqual(['s1']);
  connections[0]!.draft('writing', 'Hel');
  await settle();
  expect(view.drafts.map((draft) => [draft.sessionId, draft.text])).toEqual([['s1', 'Hel']]);
  connections[0]!.draft('writing', 'Hello');
  connections[0]!.draft('sent', 'Hello');
  await settle();
  expect(view.drafts[0]).toMatchObject({ state: 'sent', text: 'Hello' });
  expect(posted).toBe(1);
  await show(['s1'], [post('m1', 'Hello')]);
  expect(view.drafts).toEqual([]);
  expect(view.adopted.get('m1')).toBe('d1');
});

test('one stream per session: a session that stays keeps its connection, one that goes takes its unfinished draft', async () => {
  await show(['s1', 's2']);
  expect(live()).toEqual(['s1', 's2']);
  connections[0]!.draft('writing', 'Never sent');
  connections[1]!.draft('writing', 'Still going', 'd2');
  await settle();
  expect(view.drafts).toHaveLength(2);
  await show(['s2', 's3']);
  expect(live()).toEqual(['s2', 's3']);
  expect(connections).toHaveLength(3);
  expect(view.drafts.map((draft) => draft.draftId)).toEqual(['d2']);
  await act(async () => renderer?.unmount());
  renderer = null;
  expect(live()).toEqual([]);
});

test('a session that asks its person, and one whose ask is answered, says so at once', async () => {
  await show(['s1']);
  connections[0]!.event('session.status');
  await settle();
  expect(asked).toBe(0);
  for (const type of ['permission.asked', 'permission.replied', 'question.asked', 'question.replied', 'question.rejected']) connections[0]!.event(type);
  await settle();
  expect(asked).toBe(5);
  // A connector approval: only a count that moves is news.
  for (const count of [0, 1, 1, 0]) connections[0]!.audit(count);
  await settle();
  expect(asked).toBe(7);
});

test('no session, no stream', async () => {
  await show([]);
  expect(connections).toEqual([]);
  expect(view.drafts).toEqual([]);
});

test('a finished kortix command is read once: it may have opened a change request', async () => {
  await show(['s1']);
  const v1 = (id: string, status: string, command: string) =>
    connections[0]!.event('message.part.updated', { part: { type: 'tool', callID: id, state: { status, input: { command } } } });
  v1('c1', 'running', 'git push && kortix cr open --title "Add a page"');
  v1('c2', 'completed', 'ls /workspace/kortix');
  await settle();
  expect(asked).toBe(0);
  v1('c1', 'completed', 'git push && kortix cr open --title "Add a page"');
  v1('c1', 'completed', 'git push && kortix cr open --title "Add a page"');
  await settle();
  expect(asked).toBe(1);
  // The same fact on a stream that carries the session log.
  const v2 = (done: boolean) =>
    connections[0]!.event('log.message', { rev: 1, message: { blocks: [{ type: 'text' }, { type: 'tool_call', call_id: 'c3', input: { command: 'kortix cr open' }, status: done ? 'complete' : 'running' }] } });
  v2(false);
  await settle();
  expect(asked).toBe(1);
  v2(true);
  v2(true);
  connections[0]!.event('log.message', { rev: 2, message_id: 'gone' });
  await settle();
  expect(asked).toBe(2);
});
