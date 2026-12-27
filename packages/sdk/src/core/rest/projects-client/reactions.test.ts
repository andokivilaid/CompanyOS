import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import {
  addMessageReaction,
  getAgentFeedback,
  listMessageReactions,
  reactionsOn,
  removeMessageReaction,
  replyMessageKey,
  threadMessageKey,
  tappableAskOptions,
} from './reactions';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  nextResponse = { status: 200, body: {} };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), { status: nextResponse.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const last = () => calls[calls.length - 1]!;

test('listMessageReactions GETs the reactions of many threads in one request', async () => {
  const group = { session_id: 's1', message_key: 'root', emoji: '👍', count: 2, user_ids: ['u1', 'u2'], option: null };
  nextResponse = { status: 200, body: { reactions: [group] } };
  const out = await listMessageReactions('P1', ['s1', 's2']);
  const url = new URL(last().url);
  expect(url.pathname).toBe('/workspaces/P1/reactions');
  expect(url.searchParams.get('session_ids')).toBe('s1,s2');
  expect(out).toEqual([group]);
});

test('listMessageReactions asks nothing for no threads', async () => {
  expect(await listMessageReactions('P1', [])).toEqual([]);
  expect(calls).toHaveLength(0);
});

test('addMessageReaction PUTs the message key and emoji and returns the answer it gave', async () => {
  nextResponse = {
    status: 200,
    body: { ok: true, message_key: 'question:q1', emoji: '✅', answer: { status: 'answered', question_id: 'q1', option: 'Yes', delivery: 'delivered' } },
  };
  const out = await addMessageReaction('P1', 's 1', { message_key: 'question:q1', emoji: '✅' });
  expect(last().url).toBe('http://test.local/workspaces/P1/sessions/s%201/reactions');
  expect(last().method).toBe('PUT');
  expect(last().body).toEqual({ message_key: 'question:q1', emoji: '✅' });
  expect(out.answer).toEqual({ status: 'answered', question_id: 'q1', option: 'Yes', delivery: 'delivered' });
});

test('addMessageReaction sends confirm, and the answer says the reply was confirmed', async () => {
  nextResponse = {
    status: 200,
    body: { ok: true, message_key: 'reply:m1', emoji: '✅', answer: { status: 'confirmed', intent: 'yes', delivery: 'queued' } },
  };
  const out = await addMessageReaction('P1', 's1', { message_key: 'reply:m1', emoji: '✅', confirm: true });
  expect(last().body).toEqual({ message_key: 'reply:m1', emoji: '✅', confirm: true });
  expect(out.answer).toEqual({ status: 'confirmed', intent: 'yes', delivery: 'queued' });
});

test('removeMessageReaction DELETEs with the key and emoji in the query', async () => {
  nextResponse = { status: 200, body: { removed: true, answered: false } };
  expect(await removeMessageReaction('P1', 's1', { message_key: 'root', emoji: '👍' })).toEqual({ removed: true, answered: false });
  const url = new URL(last().url);
  expect(last().method).toBe('DELETE');
  expect(url.pathname).toBe('/workspaces/P1/sessions/s1/reactions');
  expect(url.searchParams.get('message_key')).toBe('root');
  expect(url.searchParams.get('emoji')).toBe('👍');
});

test('getAgentFeedback GETs the counts for one agent', async () => {
  nextResponse = { status: 200, body: { agent: 'kortix', up: 4, down: 1, days: 30 } };
  expect(await getAgentFeedback('P1', 'kortix')).toEqual({ agent: 'kortix', up: 4, down: 1, days: 30 });
  expect(last().url).toBe('http://test.local/workspaces/P1/agents/kortix/feedback');
});

test('addMessageReaction throws the API error of a refused reaction', async () => {
  nextResponse = { status: 400, body: { error: 'message_key must be root', code: 'INVALID_REACTION' } };
  await expect(addMessageReaction('P1', 's1', { message_key: 'nope', emoji: '👍' })).rejects.toThrow('message_key must be root');
});

test('replyMessageKey keys a reply by its message id, in the characters a key allows', () => {
  expect(replyMessageKey('msg_01JX4Z9Q')).toBe('reply:msg_01JX4Z9Q');
  expect(replyMessageKey('msg:01/JX')).toBe('reply:msg01JX');
  expect(replyMessageKey('x'.repeat(80))).toBe(`reply:${'x'.repeat(64)}`);
  expect(replyMessageKey('::')).toBe('reply:unknown');
});

test('threadMessageKey keys a person\'s later message by its id, in the characters a key allows', () => {
  expect(threadMessageKey('msg_01JX4Z9Q')).toBe('message:msg_01JX4Z9Q');
  expect(threadMessageKey('msg:01/JX')).toBe('message:msg01JX');
  expect(threadMessageKey('::')).toBe('message:unknown');
});

test('tappableAskOptions lists the options of a single single-choice question, else null', () => {
  const ask = (questions: unknown[]) => ({ kind: 'question' as const, question: { questions } }) as never;
  const yesNo = { question: 'Open the PR?', header: 'PR', options: [{ label: 'Yes' }, { label: 'No' }] };
  expect(tappableAskOptions(ask([yesNo]))).toEqual({ options: ['Yes', 'No'], quorum: null });
  expect(tappableAskOptions(ask([{ ...yesNo, quorum: 2 }]))).toEqual({ options: ['Yes', 'No'], quorum: 2 });
  expect(tappableAskOptions(ask([{ ...yesNo, multiple: true }]))).toBeNull();
  expect(tappableAskOptions(ask([yesNo, yesNo]))).toBeNull();
  expect(tappableAskOptions({ kind: 'permission' } as never)).toBeNull();
});

test('reactionsOn keeps one message of one thread, plain reactions apart from picks', () => {
  const groups = [
    { session_id: 's1', message_key: 'root', emoji: '👍', count: 2, user_ids: ['u1', 'u2'], option: null },
    { session_id: 's1', message_key: 'question:q1', emoji: '☑️', count: 1, user_ids: ['u1'], option: 'Yes' },
    { session_id: 's1', message_key: 'question:q1', emoji: '🎉', count: 1, user_ids: ['u3'], option: null },
    { session_id: 's2', message_key: 'root', emoji: '👍', count: 1, user_ids: ['u9'], option: null },
  ];
  expect(reactionsOn(groups, 's1', 'root', 'u1')).toEqual({
    reactions: [{ emoji: '👍', count: 2, mine: true, user_ids: ['u1', 'u2'] }],
    picks: [],
  });
  expect(reactionsOn(groups, 's1', 'question:q1', 'u3')).toEqual({
    reactions: [{ emoji: '🎉', count: 1, mine: true, user_ids: ['u3'] }],
    picks: [{ option: 'Yes', count: 1, mine: false, user_ids: ['u1'] }],
  });
});
