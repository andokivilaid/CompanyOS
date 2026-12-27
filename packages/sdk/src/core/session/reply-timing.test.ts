import { beforeEach, expect, test } from 'bun:test';
import type { SessionLogMessage } from '../session-log/types';
import { createReplyTimer } from './reply-timing';

/** A clock the test moves by hand. */
let nowMs = 0;
let reports: Array<{ projectId: string; sessionId: string; body: Record<string, unknown> }> = [];
const timer = () =>
  createReplyTimer({
    now: () => nowMs,
    report: async (projectId, sessionId, body) => {
      reports.push({ projectId, sessionId, body: { ...body } });
    },
  });

beforeEach(() => {
  nowMs = 1_000;
  reports = [];
});

const message = (over: Partial<SessionLogMessage>): SessionLogMessage =>
  ({
    message_id: 'm', thread_id: 't', seq: 1, role: 'assistant', kind: 'turn', status: 'streaming', in_context: true,
    model: null, usage: null, finish: null, error: null, created_at: '', completed_at: null, producer: {}, blocks: [],
    ...over,
  }) as SessionLogMessage;
const userMessage = (id: string, seq: number) => message({ message_id: id, role: 'user', seq, blocks: [{ id: 'b', type: 'text', text: 'hi' }] });
const reply = (seq: number, blocks: SessionLogMessage['blocks'], replyTo: string | null = null) =>
  message({ message_id: `a${seq}`, seq, reply_to: replyTo, blocks });

test('a running-session prompt reports send, post and visible once its reply shows text', () => {
  const t = timer();
  nowMs = 1_150; // the POST just answered
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 1_020 });

  nowMs = 2_000;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: '' }])]);
  expect(reports).toHaveLength(0); // an empty block shows nothing yet

  nowMs = 2_400;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hel' }])]);
  expect(reports).toEqual([
    { projectId: 'P', sessionId: 'S', body: { message_id: 'msg_1', client_send_ms: 20, client_post_ms: 130, client_visible_ms: 1_400 } },
  ]);

  nowMs = 3_000;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hello' }])]);
  expect(reports).toHaveLength(1); // once
});

test("an earlier turn's reply is not this prompt's reply", () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_2', enterAtMs: 1_000 });
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer' }])]);
  expect(reports).toHaveLength(0);
  t.observe('S', [
    userMessage('msg_1', 1),
    reply(2, [{ id: 'r', type: 'text', text: 'old answer' }]),
    userMessage('msg_2', 3),
    reply(4, [{ id: 'k', type: 'reasoning', text: 'thinking' }]),
  ]);
  expect(reports.map((r) => r.body.message_id)).toEqual(['msg_2']);
});

test('a reply that names the prompt counts even when the user message was re-minted', () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000 });
  nowMs = 1_800;
  t.observe('S', [userMessage('msg_delivered', 1), reply(2, [{ id: 'c', type: 'tool_call' } as never], 'msg_arrival')]);
  expect(reports[0]?.body).toEqual({ message_id: 'msg_arrival', client_visible_ms: 800 });
});

test("a new session's first prompt is reported as first, from the first assistant content", () => {
  const t = timer();
  nowMs = 1_300;
  t.start({ projectId: 'P', sessionId: 'S', first: true, enterAtMs: 1_000, requestAtMs: 1_005 });
  nowMs = 6_000;
  t.observe('OTHER', [reply(1, [{ id: 'r', type: 'text', text: 'x' }])]);
  expect(reports).toHaveLength(0); // another session
  t.observe('S', [userMessage('msg_reminted', 1), reply(2, [{ id: 'r', type: 'text', text: 'ready' }])]);
  expect(reports[0]?.body).toEqual({ first: true, client_send_ms: 5, client_post_ms: 295, client_visible_ms: 5_000 });
});

test('a prompt whose reply never shows is dropped after 10 minutes, and a failed report never throws', async () => {
  const failing = createReplyTimer({ now: () => nowMs, report: async () => Promise.reject(new Error('404')) });
  failing.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000 });
  failing.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }])]);
  await Promise.resolve();
  const throwing = createReplyTimer({ now: () => nowMs, report: () => { throw new Error('sync'); } });
  throwing.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000 });
  throwing.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }])]);

  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_late', enterAtMs: 1_000 });
  nowMs = 1_000 + 10 * 60_000 + 1;
  t.observe('S', [userMessage('msg_late', 1), reply(2, [{ id: 'r', type: 'text', text: 'late' }])]);
  expect(reports).toHaveLength(0);
});

test('a re-minted prompt (its echo and reply carry a new id) takes the next new reply', () => {
  const t = timer();
  const earlier = [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer' }])];
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000, messages: earlier });
  nowMs = 4_000;
  t.observe('S', [...earlier, userMessage('msg_delivered', 3), reply(4, [{ id: 'r', type: 'text', text: 'new' }], 'msg_delivered')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_arrival', client_visible_ms: 3_000 }]);
});

test('two queued re-minted prompts take the new replies in order, never the same one twice', () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_x', enterAtMs: 1_000, messages: [] });
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_y', enterAtMs: 1_100, messages: [] });
  nowMs = 3_000;
  const first = [userMessage('new_x', 1), reply(2, [{ id: 'r', type: 'text', text: 'to x' }], 'new_x')];
  t.observe('S', first);
  expect(reports.map((r) => r.body.message_id)).toEqual(['msg_x']);
  nowMs = 3_500;
  t.observe('S', first);
  expect(reports).toHaveLength(1); // x's reply is not y's
  nowMs = 5_000;
  t.observe('S', [...first, userMessage('new_y', 3), reply(4, [{ id: 'r', type: 'text', text: 'to y' }], 'new_y')]);
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_x', 2_000], ['msg_y', 3_900]]);

  // In Send order, also when the later send's POST answers first.
  reports = [];
  const swapped = timer();
  swapped.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_y', enterAtMs: 1_100, messages: [] });
  swapped.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_x', enterAtMs: 1_000, messages: [] });
  nowMs = 3_000;
  swapped.observe('S', first);
  nowMs = 5_000;
  swapped.observe('S', [...first, userMessage('new_y', 3), reply(4, [{ id: 'r', type: 'text', text: 'to y' }], 'new_y')]);
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_x', 2_000], ['msg_y', 3_900]]);
});

test('a start that names neither the prompt nor first is ignored and takes no reply', () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', enterAtMs: 1_000, messages: [] });
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_100, messages: [] });
  nowMs = 2_000;
  t.observe('S', [userMessage('new_b', 1), reply(2, [{ id: 'r', type: 'text', text: 'hi' }], 'new_b')]);
  expect(reports.map((r) => r.body.message_id)).toEqual(['msg_b']);
});

test('request steps on a clock that ran backwards are left out, never negative', () => {
  const t = timer();
  nowMs = 1_100;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 900, answeredAtMs: 1_050 });
  nowMs = 1_500;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }])]);
  expect(reports[0]?.body).toEqual({ message_id: 'msg_1', client_visible_ms: 500 });
});

// A running session can stream a whole reply before its prompt POST answers.
// A hold opened before the POST keeps when each reply first showed; the report
// still goes once, after the POST accepts the prompt.
test('a reply shown in full before the POST answers is reported once, at the answer, from when it showed', () => {
  const t = timer();
  const release = t.hold('S', undefined);
  nowMs = 1_400;
  const early = [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hello' }], 'msg_1')];
  t.observe('S', early);
  expect(reports).toHaveLength(0); // not before the POST accepts the prompt

  nowMs = 1_900; // the POST answers; the transcript does not change again
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 1_020, messages: early });
  release();
  expect(reports).toEqual([
    { projectId: 'P', sessionId: 'S', body: { message_id: 'msg_1', client_send_ms: 20, client_post_ms: 880, client_visible_ms: 400 } },
  ]);

  nowMs = 2_500; // a later chunk neither replaces the first observation nor reports again
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hello world' }], 'msg_1')]);
  expect(reports).toHaveLength(1);
});

test('the first text before the answer is kept when more text follows after it', () => {
  const t = timer();
  const release = t.hold('S', undefined);
  nowMs = 1_300;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'He' }])]);
  nowMs = 1_600;
  const later = [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hello' }])];
  t.observe('S', later);
  nowMs = 1_900;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 1_000, messages: later });
  release();
  nowMs = 2_400;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'Hello there' }])]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_1', client_send_ms: 0, client_post_ms: 900, client_visible_ms: 300 }]);
});

test('controls: a reply after the answer, and a first prompt, report as without a hold', () => {
  const t = timer();
  const release = t.hold('S', undefined);
  nowMs = 1_200;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, requestAtMs: 1_000, messages: [] });
  release();
  expect(reports).toHaveLength(0);
  nowMs = 1_700;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }], 'msg_1')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_1', client_send_ms: 0, client_post_ms: 200, client_visible_ms: 700 }]);

  // A first prompt never takes the early path: it reports on the next look, as before.
  reports = [];
  const first = timer();
  const held = first.hold('N', undefined);
  nowMs = 2_000;
  const shown = [userMessage('msg_reminted', 1), reply(2, [{ id: 'r', type: 'text', text: 'ready' }])];
  first.observe('N', shown);
  nowMs = 2_500;
  first.start({ projectId: 'P', sessionId: 'N', first: true, enterAtMs: 1_000 });
  held();
  expect(reports).toHaveLength(0);
  nowMs = 3_000;
  first.observe('N', [...shown]);
  expect(reports.map((r) => r.body)).toEqual([{ first: true, client_visible_ms: 2_000 }]);
});

test("an earlier reply, another person's reply and a re-minted reply shown before the answer are not this prompt's", () => {
  const t = timer();
  const earlier = [userMessage('msg_0', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer' }], 'msg_0')];
  const release = t.hold('S', earlier);
  nowMs = 1_200;
  const pendingAck = [
    ...earlier,
    userMessage('msg_other', 3),
    reply(4, [{ id: 'r', type: 'text', text: 'their answer' }], 'msg_other'),
    userMessage('msg_reminted', 5),
    reply(6, [{ id: 'r', type: 'text', text: 'unproven answer' }], 'msg_reminted'),
  ];
  t.observe('S', pendingAck);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: earlier });
  release();
  expect(reports).toHaveLength(0);
  // Nor is the next message: the re-minted reply may have been this prompt's, so it stays unattributed.
  nowMs = 2_000;
  t.observe('S', [...pendingAck, reply(7, [{ id: 'r', type: 'text', text: 'next step' }], 'msg_reminted')]);
  expect(reports).toHaveLength(0);
});

test('replies on screen at Send leave a re-minted prompt its first new reply, as without a hold', () => {
  const t = timer();
  const earlier = [userMessage('msg_0', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer' }], 'msg_0')];
  const release = t.hold('S', earlier);
  nowMs = 1_200;
  const streaming = [userMessage('msg_0', 1), reply(2, [{ id: 'r', type: 'text', text: 'old answer, longer' }], 'msg_0')];
  t.observe('S', streaming);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000, messages: streaming });
  release();
  nowMs = 3_000;
  t.observe('S', [...streaming, userMessage('msg_delivered', 3), reply(4, [{ id: 'r', type: 'text', text: 'new' }], 'msg_delivered')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_arrival', client_visible_ms: 2_000 }]);
});

test('a send the POST refused never reports, and its observations do not outlive the hold', () => {
  const t = timer();
  const refused = t.hold('S', undefined);
  nowMs = 1_200;
  const shown = [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }], 'msg_1')];
  t.observe('S', shown);
  refused();
  expect(reports).toHaveLength(0);

  // A later hold starts empty: the refused send's observation is not reused.
  const retry = t.hold('S', undefined);
  nowMs = 2_000;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_900, messages: shown });
  retry();
  expect(reports).toHaveLength(0);
});

test('an observation in one session never times a send in another', () => {
  const t = timer();
  const releaseA = t.hold('A', undefined);
  const releaseB = t.hold('B', undefined);
  nowMs = 1_200;
  t.observe('A', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'in A' }], 'msg_1')]);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'B', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  releaseB();
  releaseA();
  expect(reports).toHaveLength(0);
});

test('concurrent sends each take their own early reply, not the earliest text', () => {
  const t = timer();
  const releaseA = t.hold('S', undefined);
  const releaseB = t.hold('S', undefined);
  nowMs = 1_200; // B's reply shows first
  const bFirst = [userMessage('msg_b', 1), reply(2, [{ id: 'r', type: 'text', text: 'to b' }], 'msg_b')];
  t.observe('S', bFirst);
  nowMs = 1_400;
  const both = [...bFirst, userMessage('msg_a', 3), reply(4, [{ id: 'r', type: 'text', text: 'to a' }], 'msg_a')];
  t.observe('S', both);
  nowMs = 1_800;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 1_000, messages: both });
  releaseA();
  nowMs = 2_000;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_100, messages: both });
  releaseB();
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_a', 400], ['msg_b', 100]]);
});

test('a reply that names its prompt goes to that prompt, before any reply that only comes after it', () => {
  const t = timer();
  const releaseA = t.hold('S', undefined);
  const releaseB = t.hold('S', undefined);
  nowMs = 1_100; // both prompts are in; B's reply shows first
  const bFirst = [userMessage('msg_a', 1), userMessage('msg_b', 2), reply(3, [{ id: 'r', type: 'text', text: 'to b' }], 'msg_b')];
  t.observe('S', bFirst);
  nowMs = 1_400;
  const both = [...bFirst, reply(4, [{ id: 'r', type: 'text', text: 'to a' }], 'msg_a')];
  t.observe('S', both);
  nowMs = 1_800;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 1_000, messages: [] });
  releaseA();
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_000, messages: [] });
  releaseB();
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_a', 400], ['msg_b', 100]]);

  // The same after the answer: a waiting send never takes a reply that names another waiting send.
  reports = [];
  const late = timer();
  late.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 1_000, messages: [] });
  late.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_000, messages: [] });
  nowMs = 2_000;
  late.observe('S', [userMessage('msg_b', 1), reply(2, [{ id: 'r', type: 'text', text: 'to b' }], 'msg_b')]);
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_b', 1_000]]);
  nowMs = 2_500;
  late.observe('S', [
    userMessage('msg_b', 1),
    reply(2, [{ id: 'r', type: 'text', text: 'to b' }], 'msg_b'),
    userMessage('msg_a', 3),
    reply(4, [{ id: 'r', type: 'text', text: 'to a' }], 'msg_a'),
  ]);
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_b', 1_000], ['msg_a', 1_500]]);
});

test("a reply that names another person's prompt is never this prompt's, before or after the answer", () => {
  const foreign = [
    userMessage('msg_1', 1),
    userMessage('msg_other', 2),
    reply(3, [{ id: 'r', type: 'text', text: 'their answer' }], 'msg_other'),
  ];
  const t = timer();
  const release = t.hold('S', undefined);
  nowMs = 1_200;
  t.observe('S', foreign);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  release();
  nowMs = 1_700;
  t.observe('S', foreign);
  expect(reports).toHaveLength(0);
  nowMs = 2_000;
  t.observe('S', [...foreign, reply(4, [{ id: 'r', type: 'text', text: 'mine' }], 'msg_1')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_1', client_visible_ms: 1_000 }]);

  // The same with no hold: a send noted at its answer.
  reports = [];
  const acked = timer();
  acked.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  nowMs = 1_500;
  acked.observe('S', foreign);
  expect(reports).toHaveLength(0);

  // An earlier prompt still running at Send: its reply names it, so a re-minted send waits for its own.
  reports = [];
  const running = timer();
  const atSend = [userMessage('msg_0', 1)];
  running.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000, messages: atSend });
  nowMs = 2_000;
  const earlierReply = [...atSend, reply(2, [{ id: 'r', type: 'text', text: 'old answer' }], 'msg_0')];
  running.observe('S', earlierReply);
  expect(reports).toHaveLength(0);
  nowMs = 3_000;
  running.observe('S', [...earlierReply, userMessage('msg_delivered', 3), reply(4, [{ id: 'r', type: 'text', text: 'new' }], 'msg_delivered')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_arrival', client_visible_ms: 2_000 }]);
});

test('a reply one session took does not hide a reply with the same id from the next send', () => {
  const t = timer();
  const shown = [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'ok' }], 'msg_1')];
  const releaseA = t.hold('A', undefined);
  nowMs = 1_200;
  t.observe('A', shown);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'A', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  releaseA();
  expect(reports.map((r) => [r.sessionId, r.body.client_visible_ms])).toEqual([['A', 200]]);

  // Session B: the same ids (a reused or another session), sent after A settled.
  nowMs = 2_000;
  t.start({ projectId: 'P', sessionId: 'B', messageId: 'msg_1', enterAtMs: 2_000, messages: [] });
  nowMs = 2_300;
  t.observe('B', shown);
  // Session A again, its log started over (the same reply id): A's settled send no longer holds it.
  const restarted = t.hold('A', undefined);
  nowMs = 2_350;
  t.observe('A', shown);
  nowMs = 2_400;
  t.start({ projectId: 'P', sessionId: 'A', messageId: 'msg_1', enterAtMs: 2_300, messages: [] });
  restarted();
  // And session A again, after its earlier send settled.
  const releaseAgain = t.hold('A', shown);
  nowMs = 2_600;
  const next = [...shown, userMessage('msg_2', 3), reply(4, [{ id: 'r', type: 'text', text: 'again' }], 'msg_2')];
  t.observe('A', next);
  nowMs = 2_900;
  t.start({ projectId: 'P', sessionId: 'A', messageId: 'msg_2', enterAtMs: 2_500, messages: shown });
  releaseAgain();
  expect(reports.map((r) => [r.sessionId, r.body.message_id, r.body.client_visible_ms])).toEqual([
    ['A', 'msg_1', 200],
    ['B', 'msg_1', 300],
    ['A', 'msg_1', 50],
    ['A', 'msg_2', 100],
  ]);
});

test('an earlier turn that streams while the POST is open leaves a re-minted send its own reply', () => {
  const t = timer();
  const atSend = [userMessage('msg_0', 1)];
  const release = t.hold('S', atSend);
  nowMs = 1_200;
  const streaming = [...atSend, reply(2, [{ id: 'r', type: 'text', text: 'old answer' }], 'msg_0')];
  t.observe('S', streaming);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000, messages: atSend });
  release();
  nowMs = 3_000;
  t.observe('S', [...streaming, userMessage('msg_delivered', 3), reply(4, [{ id: 'r', type: 'text', text: 'new' }], 'msg_delivered')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_arrival', client_visible_ms: 2_000 }]);
});

test('a reply that names no prompt belongs to the nearest prompt before it', () => {
  const t = timer();
  const release = t.hold('S', undefined);
  nowMs = 1_200;
  const theirs = [userMessage('msg_1', 1), userMessage('msg_other', 2), reply(3, [{ id: 'r', type: 'text', text: 'their answer' }])];
  t.observe('S', theirs);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  release();
  nowMs = 1_800;
  t.observe('S', theirs);
  expect(reports).toHaveLength(0);
  // The same with no hold: a send noted at its answer.
  const acked = timer();
  acked.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  acked.observe('S', theirs);
  expect(reports).toHaveLength(0);

  // Two sends: each takes the unparented reply after its own prompt, whatever the ACK order.
  const both = timer();
  const releaseA = both.hold('S', undefined);
  const releaseB = both.hold('S', undefined);
  nowMs = 2_100; // B's reply shows first; A's reply has no content yet
  const queued = (aText: string) => [
    userMessage('msg_a', 1),
    reply(2, [{ id: 'r', type: 'text', text: aText }]),
    userMessage('msg_b', 3),
    reply(4, [{ id: 'r', type: 'text', text: 'to b' }]),
  ];
  both.observe('S', queued(''));
  nowMs = 2_400;
  both.observe('S', queued('to a'));
  nowMs = 2_600;
  both.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 2_000, messages: [] });
  releaseB();
  both.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 2_000, messages: [] });
  releaseA();
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_b', 100], ['msg_a', 400]]);
});

test('an early reply the transcript pairs only later is reported from when it first showed', () => {
  const t = timer();
  const release = t.hold('S', []);
  nowMs = 1_200; // the reply shows before its prompt's echo: nothing pairs it yet
  const early = [reply(3, [{ id: 'r', type: 'text', text: 'answer' }])];
  t.observe('S', early);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  release();
  expect(reports).toHaveLength(0);
  nowMs = 2_000; // the echo arrives: the reply now comes after the prompt's message
  t.observe('S', [userMessage('msg_1', 1), ...early]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_1', client_visible_ms: 200 }]);

  // The reply shows after the answer, still before its prompt's echo: the time it showed is kept too.
  reports = [];
  const later = timer();
  const held = later.hold('S', []);
  nowMs = 1_200; // a reply nothing pairs shows while the POST is open: only the pairing may name one now
  const unproven = reply(2, [{ id: 'r', type: 'text', text: 'unproven' }]);
  later.observe('S', [unproven]);
  nowMs = 1_500;
  later.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  held();
  nowMs = 1_700;
  const own = reply(4, [{ id: 'r', type: 'text', text: 'own' }]);
  later.observe('S', [unproven, own]);
  expect(reports).toHaveLength(0);
  nowMs = 2_000;
  later.observe('S', [unproven, userMessage('msg_1', 3), own]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_1', client_visible_ms: 700 }]);
});

test('a send answered after the 10-minute limit is dropped, even with a reply shown before', () => {
  const t = timer();
  const release = t.hold('S', []);
  nowMs = 1_000 + 10 * 60_000 + 1;
  t.observe('S', [userMessage('msg_1', 1), reply(2, [{ id: 'r', type: 'text', text: 'late' }], 'msg_1')]);
  nowMs += 1_000;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_1', enterAtMs: 1_000, messages: [] });
  release();
  expect(reports).toHaveLength(0);
});

test('a send answered first guesses no reply while another POST of the session is open', () => {
  for (const [first, second] of [['msg_a', 'msg_b'], ['msg_b', 'msg_a']] as const) {
    reports = [];
    const t = timer();
    const releases = { msg_a: t.hold('S', []), msg_b: t.hold('S', []) };
    nowMs = 1_100;
    t.start({ projectId: 'P', sessionId: 'S', messageId: first, enterAtMs: 1_000, messages: [] });
    releases[first]();
    nowMs = 1_300; // the other send's turn shows; its POST has not answered yet
    const secondTurn = [userMessage(second, 1), reply(2, [{ id: 'r', type: 'text', text: 'second' }], second)];
    t.observe('S', secondTurn);
    expect(reports).toHaveLength(0);
    nowMs = 1_600;
    t.start({ projectId: 'P', sessionId: 'S', messageId: second, enterAtMs: 1_000, messages: [] });
    releases[second]();
    nowMs = 2_000;
    t.observe('S', [...secondTurn, userMessage(first, 3), reply(4, [{ id: 'r', type: 'text', text: 'first' }], first)]);
    expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([[second, 300], [first, 1_000]]);
  }
});

test("a reply first seen while another send's POST was open is never guessed, nor are the later steps of its prompt", () => {
  for (const [first, second] of [['msg_a', 'msg_b'], ['msg_b', 'msg_a']] as const) {
    reports = [];
    const t = timer();
    const releases = { msg_a: t.hold('S', []), msg_b: t.hold('S', []) };
    nowMs = 1_100;
    t.start({ projectId: 'P', sessionId: 'S', messageId: first, enterAtMs: 1_000, messages: [] });
    releases[first]();
    nowMs = 1_300; // the other send's re-minted turn shows while its POST is open
    const reminted = [userMessage(`${second}_reminted`, 1), reply(2, [{ id: 'r', type: 'text', text: 'theirs' }], `${second}_reminted`)];
    t.observe('S', reminted);
    nowMs = 1_600;
    t.start({ projectId: 'P', sessionId: 'S', messageId: second, enterAtMs: 1_000, messages: [] });
    releases[second]();
    nowMs = 2_000;
    t.observe('S', [...reminted, reply(3, [{ id: 'r', type: 'text', text: 'next step' }], `${second}_reminted`)]);
    expect(reports).toHaveLength(0);
  }

  // A reply that shows before any prompt: the echo that comes later does not make it a guess.
  reports = [];
  const t = timer();
  const releaseA = t.hold('S', []);
  const releaseB = t.hold('S', []);
  nowMs = 1_100;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 1_000, messages: [] });
  releaseA();
  nowMs = 1_300;
  const early = reply(2, [{ id: 'r', type: 'text', text: 'theirs' }]);
  t.observe('S', [early]);
  nowMs = 1_600;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_000, messages: [] });
  releaseB();
  nowMs = 2_000;
  const echoed = [userMessage('msg_b_reminted', 1), early];
  t.observe('S', echoed);
  expect(reports).toHaveLength(0);
  nowMs = 2_300; // the echo gave the early reply its prompt: that prompt's next step is not a guess either
  t.observe('S', [...echoed, reply(3, [{ id: 'r', type: 'text', text: 'next step' }], 'msg_b_reminted')]);
  expect(reports).toHaveLength(0);

  // Nor for a send that comes after both POSTs answered.
  const after = timer();
  const releaseFirst = after.hold('S', []);
  nowMs = 1_300;
  after.observe('S', [early]);
  nowMs = 1_600;
  after.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_000, messages: [] });
  releaseFirst();
  nowMs = 1_800;
  const releaseNext = after.hold('S', [early]);
  after.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_c', enterAtMs: 1_700, messages: [early] });
  releaseNext();
  nowMs = 2_300;
  after.observe('S', [...echoed, reply(3, [{ id: 'r', type: 'text', text: 'next step' }], 'msg_b_reminted')]);
  expect(reports).toHaveLength(0);

  // An echo that sorts after the early reply never names its prompt: the send it may answer takes only a paired reply.
  const unnamed = timer();
  const releaseC = unnamed.hold('S', []);
  const releaseD = unnamed.hold('S', []);
  nowMs = 1_100;
  unnamed.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 1_000, messages: [] });
  releaseC();
  nowMs = 1_300;
  const first = reply(1, [{ id: 'r', type: 'text', text: 'theirs' }]);
  unnamed.observe('S', [first]);
  nowMs = 1_600;
  unnamed.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_000, messages: [] });
  releaseD();
  nowMs = 2_300;
  const unnamedNext = [first, userMessage('msg_b_reminted', 2), reply(3, [{ id: 'r', type: 'text', text: 'next step' }], 'msg_b_reminted')];
  unnamed.observe('S', unnamedNext);
  expect(reports).toHaveLength(0);

  // Nor does a send that comes after both POSTs answered.
  const unnamedAfter = timer();
  const releaseE = unnamedAfter.hold('S', []);
  nowMs = 1_300;
  unnamedAfter.observe('S', [first]);
  nowMs = 1_600;
  unnamedAfter.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_000, messages: [] });
  releaseE();
  nowMs = 1_800;
  const releaseF = unnamedAfter.hold('S', [first]);
  unnamedAfter.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_c', enterAtMs: 1_700, messages: [first] });
  releaseF();
  nowMs = 2_300;
  unnamedAfter.observe('S', unnamedNext);
  expect(reports).toHaveLength(0);

  // A reply another send took during the POST: its prompt's next step is not a guess either.
  const took = timer();
  const releaseG = took.hold('S', []);
  nowMs = 1_100;
  took.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_a', enterAtMs: 1_000, messages: [] });
  releaseG();
  const releaseH = took.hold('S', []);
  nowMs = 1_300; // A's turn shows during B's POST, and A takes it
  const turnA = [userMessage('msg_a', 1), reply(2, [{ id: 'r', type: 'text', text: 'to a' }])];
  took.observe('S', turnA);
  nowMs = 1_400;
  took.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_b', enterAtMs: 1_200, messages: [] });
  releaseH();
  nowMs = 1_600;
  const stepA = [...turnA, reply(3, [{ id: 'r', type: 'text', text: 'a step' }])];
  took.observe('S', stepA);
  nowMs = 2_000;
  took.observe('S', [...stepA, userMessage('msg_b', 4), reply(5, [{ id: 'r', type: 'text', text: 'to b' }])]);
  expect(reports.map((r) => [r.body.message_id, r.body.client_visible_ms])).toEqual([['msg_a', 300], ['msg_b', 800]]);
});

test('an earlier legacy reply that streams while the POST is open leaves a re-minted send its own reply', () => {
  const t = timer();
  const atSend = [userMessage('msg_0', 1)];
  const release = t.hold('S', atSend);
  nowMs = 1_200;
  const streaming = [...atSend, reply(2, [{ id: 'r', type: 'text', text: 'old answer' }])];
  t.observe('S', streaming);
  nowMs = 1_500;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_arrival', enterAtMs: 1_000, messages: atSend });
  release();
  nowMs = 3_000;
  t.observe('S', [...streaming, userMessage('msg_delivered', 3), reply(4, [{ id: 'r', type: 'text', text: 'new' }], 'msg_delivered')]);
  expect(reports.map((r) => r.body)).toEqual([{ message_id: 'msg_arrival', client_visible_ms: 2_000 }]);
});

test("a new session's first prompt is timed when its reply shows, while the next send's POST is open", () => {
  const t = timer();
  t.start({ projectId: 'P', sessionId: 'S', first: true, enterAtMs: 1_000, messages: [] });
  const release = t.hold('S', []);
  nowMs = 1_300;
  const firstTurn = [userMessage('msg_first', 1), reply(2, [{ id: 'r', type: 'text', text: 'first' }], 'msg_first')];
  t.observe('S', firstTurn);
  nowMs = 1_400;
  const both = [...firstTurn, userMessage('msg_next', 3), reply(4, [{ id: 'r', type: 'text', text: 'next' }], 'msg_next')];
  t.observe('S', both);
  nowMs = 1_600;
  t.start({ projectId: 'P', sessionId: 'S', messageId: 'msg_next', enterAtMs: 1_100, messages: [] });
  release();
  expect(reports.map((r) => r.body)).toEqual([{ first: true, client_visible_ms: 300 }, { message_id: 'msg_next', client_visible_ms: 300 }]);
});
