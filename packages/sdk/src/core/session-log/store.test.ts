import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionLogPage } from './source';
import {
  EMPTY_SESSION_LOG_STATE,
  applySessionLogEvent,
  applySessionLogPage,
  isStaleSessionLogPage,
  selectSessionLog,
  selectSessionLogThread,
  trimSessionLogThread,
  type SessionLogState,
} from './store';
import type { SessionLog, SessionLogMessage, TextBlock } from './types';

const log: SessionLog = JSON.parse(readFileSync(join(import.meta.dir, '../../../../api-contract/src/__tests__/fixtures/session-log/golden21.v2.json'), 'utf8'));
const ROOT = log.threads[0]!.thread_id;
const CHILD = log.threads[1]!.thread_id;
const rootMessages = () => structuredClone(log.threads[0]!.messages);

function page(messages: SessionLogMessage[] = rootMessages(), generation = 1): SessionLogPage {
  const { threads, ...session } = structuredClone(log);
  return { session, generation, threads: threads.map(({ messages: _m, ...head }) => head), thread_id: threads[0]!.thread_id, messages, has_more: false };
}
const ev = (type: string, properties: unknown) => ({ type, properties });
const loaded = (): SessionLogState => applySessionLogPage(EMPTY_SESSION_LOG_STATE, page());
const ids = (state: SessionLogState, thread = ROOT) => (state.messages[thread] ?? []).map((m) => m.message_id);

describe('applySessionLogPage', () => {
  test('holds the session, the generation, the threads and the messages ordered by seq', () => {
    const shuffled = rootMessages().reverse();
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(shuffled, 4));
    expect(state.generation).toBe(4);
    expect(state.session.session_id).toBe(log.session_id);
    expect(Object.keys(state.threads)).toEqual([ROOT, CHILD]);
    expect('messages' in state.threads[ROOT]!).toBe(false);
    expect(ids(state)).toEqual(log.threads[0]!.messages.map((m) => m.message_id));
    expect(state.messages[CHILD]).toBeUndefined();
  });

  test('earlier sequences can still overlap by id or name a tombstoned message', () => {
    const [a, b, c] = rootMessages();
    if (!a || !b || !c) throw new Error('incomplete fixture');
    const held = { ...a, seq: c.seq + 1 };
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([held]));
    const moved = applySessionLogPage(state, page([a, b]), held.seq);
    expect(moved.messages[ROOT]).toEqual([a, b]);
    const removed = applySessionLogEvent(state, ev('log.message', { message_id: b.message_id, rev: 1 }));
    expect(ids(applySessionLogPage(removed, page([b, c]), held.seq))).toEqual([c.message_id, a.message_id]);
  });

  test('a gap reset still rejects a late streaming copy of a previously finished id', () => {
    const [, reply] = rootMessages();
    if (!reply) throw new Error('incomplete fixture');
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([reply]));
    const incoming: SessionLogMessage = { ...reply, seq: reply.seq + 10, status: 'streaming' };
    const reset = applySessionLogPage(state, { ...page([incoming]), has_more: true });
    expect(ids(reset)).toEqual([]);
  });

  test('a page retains insertion order on ties, replaces repeated ids and skips invalid messages', () => {
    const [a, b, c, d] = rootMessages();
    if (!a || !b || !c || !d) throw new Error('incomplete fixture');
    const changed = { ...a, seq: b.seq };
    const incoming = [a, b, { ...c, seq: b.seq }, { ...d, seq: 1.5 }, changed];
    const result = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(incoming));
    expect(ids(result)).toEqual([b.message_id, c.message_id, a.message_id]);
    expect(result.messages[ROOT]?.at(-1)).toBe(changed);
  });

  test('the same page read again keeps every message, the thread and the log as the same objects', () => {
    // A poll reads the newest page every few seconds. A new object for an unchanged message
    // re-rendered every turn of the transcript on every read (KRTX-5238).
    const first = loaded();
    const again = applySessionLogPage(first, page());
    const before = first.messages[ROOT]!;
    const after = again.messages[ROOT]!;
    expect(after.length).toBe(before.length);
    after.forEach((message, i) => expect(message).toBe(before[i]!));
    expect(again.messages).toBe(first.messages);
    expect(again.threads).toBe(first.threads);
    expect(selectSessionLogThread(again, ROOT)).toBe(selectSessionLogThread(first, ROOT));
    expect(selectSessionLog(again)).toBe(selectSessionLog(first));
  });

  test('a full older page preserves the loaded tail and an unchanged poll keeps the state', () => {
    const [sample] = rootMessages();
    if (!sample) throw new Error('Empty fixture');
    const all = Array.from({ length: 600 }, (_, i) => ({ ...sample, seq: i + 1, message_id: `msg_${i}` }));
    const newest = { ...page(all.slice(100)), has_more: true };
    const first = applySessionLogPage(EMPTY_SESSION_LOG_STATE, newest);
    const older = page(all.slice(0, 100));
    const next = applySessionLogPage(first, older, 101);
    expect(ids(next)).toEqual(all.map((m) => m.message_id));
    expect(next.messages[ROOT]?.[100]).toBe(first.messages[ROOT]?.[0]);
    expect(first.messages[ROOT]).toHaveLength(500);
    expect(applySessionLogPage(next, structuredClone(newest))).toBe(next);
  });

  test('loading history and polling scan the loaded tail a bounded number of times', () => {
    const [sample] = rootMessages();
    if (!sample) throw new Error('Empty fixture');
    let reads = 0;
    const tail = Array.from({ length: 500 }, (_, i) => ({
      ...sample, seq: i + 101,
      get message_id() {
        reads++;
        return `msg_tail_${i}`;
      },
    }));
    const first = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(tail));
    const older = page(Array.from({ length: 100 }, (_, i) => ({ ...sample, seq: i + 1, message_id: `msg_old_${i}` })));
    const poll = { ...page(structuredClone(tail.slice(-40))), has_more: true };
    // Count id reads instead of timing a shared CI machine. A scan per incoming
    // record costs at least 40 passes. Leave room for validation and settlement.
    reads = 0;
    const next = applySessionLogPage(first, older, 101);
    expect(next.messages[ROOT]).toHaveLength(600);
    expect(reads).toBeLessThan(8 * tail.length);
    reads = 0;
    expect(applySessionLogPage(next, poll)).toBe(next);
    expect(reads).toBeLessThan(8 * tail.length);
  });

  test('repeated ids move behind equal-seq peers only when their value changes', () => {
    const [sample] = rootMessages();
    if (!sample) throw new Error('Empty fixture');
    const make = (id: string) => ({ ...sample, message_id: id, seq: 1 });
    const a = make('msg_a');
    const b = make('msg_b');
    const c = make('msg_c');
    const changed = { ...a, completed_at: '2099-01-01T00:00:00.000Z' };
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([a, b, c, changed, { ...b }]));
    expect(ids(state)).toEqual(['msg_b', 'msg_c', 'msg_a']);
    expect(state.messages[ROOT]?.[2]).toBe(changed);
  });

  test('a page with one changed message replaces only that message', () => {
    const first = loaded();
    const changed = rootMessages();
    const target = changed.findIndex((m) => m.role === 'assistant');
    changed[target] = { ...changed[target]!, completed_at: '2099-01-01T00:00:00.000Z' };
    const again = applySessionLogPage(first, page(changed));
    const before = first.messages[ROOT]!;
    again.messages[ROOT]!.forEach((message, i) => {
      if (i === target) {
        expect(message).not.toBe(before[i]!);
        expect(message.completed_at).toBe('2099-01-01T00:00:00.000Z');
      } else expect(message).toBe(before[i]!);
    });
  });

  test('a page of an older generation leaves a newer generation in place', () => {
    const state = applySessionLogPage(loaded(), page(rootMessages(), 0));
    expect(state.generation).toBe(1);
  });

  test('a page of the same generation keeps the session fields the stream delivered', () => {
    let state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.state', { generation: 3, session: { title: 'live title' } }));
    state = applySessionLogPage(state, page(rootMessages(), 3));
    expect(state.session.title).toBe('live title');
    expect(state.session.session_id).toBe(log.session_id);
    state = applySessionLogPage(state, page(rootMessages(), 4));
    expect(state.session.title).toBe(log.title);
  });

  test('a page does not replace a message the stream delivered with a rev, nor revive a tombstone', () => {
    const [first, second] = rootMessages();
    const edited = { ...first!, blocks: [{ type: 'text', id: 'b0', text: 'edited live' } as TextBlock] };
    let state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.message', { rev: 10, message: edited }));
    state = applySessionLogEvent(state, ev('log.message', { message_id: second!.message_id, rev: 11 }));
    state = applySessionLogPage(state, page());
    expect((state.messages[ROOT]![0]!.blocks[0] as TextBlock).text).toBe('edited live');
    expect(ids(state)).not.toContain(second!.message_id);
    expect(ids(state)).toHaveLength(log.threads[0]!.messages.length - 1);
  });

  test('a newer page settles its window: a held message without a rev that it lacks was deleted, and leaves', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all));
    const gone = all[3]!;
    const live = { ...all[0]!, status: 'error' as const };
    state = applySessionLogEvent(state, ev('log.message', { rev: 9, message: live }));
    // The whole thread (has_more: false): every rev-less message the page lacks is gone.
    state = applySessionLogPage(state, page(all.filter((m) => m !== gone)));
    expect(ids(state)).not.toContain(gone.message_id);
    expect(state.messages[ROOT]![0]!.status).toBe('error');
    // A window (has_more: true) settles only from its first seq on.
    const older = all[1]!;
    const window = { ...page(all.slice(4)), has_more: true };
    state = applySessionLogPage(state, window);
    expect(ids(state)).toContain(older.message_id);
  });

  test('a stream-put message the API page lacks (API lag) survives the settle', () => {
    const all = rootMessages();
    const newest = all.at(-1)!;
    let state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.message', { rev: 5, message: newest }));
    // The API has not stored the newest message yet: its page ends one message earlier.
    state = applySessionLogPage(state, page(all.slice(0, -1)));
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
  });

  // The reported bug: replies vanish until a hard refresh. The box's page (or the device's
  // saved copy) delivered the newest turns without revs; the API's page lags the box by the
  // journal's post interval (longer when a post fails), so it ends turns earlier. Applied
  // after the box page, it settled away every reply newer than its own last message. The user
  // messages came back as provisional prompts (`sent`, the v1 optimistic rows); the replies did not.
  for (const has_more of [false, true]) {
    test(`a lagging page (has_more: ${has_more}) never removes the newer turns a fresher page delivered`, () => {
      const all = rootMessages();
      let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all));
      // A whole-thread page (has_more: false) starts at the first message; a window starts later.
      const lagging = { ...page(all.slice(has_more ? 4 : 0, -4)), has_more };
      state = applySessionLogPage(state, lagging);
      expect(ids(state)).toEqual(all.map((m) => m.message_id));
      expect(state.messages[ROOT]!.filter((m) => m.role === 'assistant')).toHaveLength(all.filter((m) => m.role === 'assistant').length);
    });
  }

  test('a page of a newer generation settles the whole tail: the restarted box never journaled the old box\'s last reply', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all, 1));
    state = applySessionLogPage(state, page(all.slice(0, -1), 2));
    expect(ids(state)).toEqual(all.slice(0, -1).map((m) => m.message_id));
  });

  test('the new generation\'s log.state frame before its page: the page still settles the old tail', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all, 1));
    state = applySessionLogEvent(state, ev('log.state', { generation: 2, session: {} }));
    state = applySessionLogPage(state, page(all.slice(0, -1), 2));
    expect(ids(state)).toEqual(all.slice(0, -1).map((m) => m.message_id));
    // A lagging page of that same generation is bounded again.
    state = applySessionLogPage(applySessionLogPage(state, page(all, 2)), page(all.slice(0, -2), 2));
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
  });

  test('an older page of the new generation read first does not stop the newest page settling the old tail', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all, 1));
    state = applySessionLogPage(state, { ...page(all.slice(0, 4), 2), has_more: false }, all[4]!.seq);
    state = applySessionLogPage(state, page(all.slice(0, -1), 2));
    expect(ids(state)).toEqual(all.slice(0, -1).map((m) => m.message_id));
  });

  test('the box\'s own page answers for the tail: a reply it lacks after its last seq leaves', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all));
    state = applySessionLogPage(state, page(all.slice(0, -1)), undefined, { box: true });
    expect(ids(state)).toEqual(all.slice(0, -1).map((m) => m.message_id));
  });

  test('a late newest page of an older generation changes nothing: a zombie box cannot restore what the new box removed', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all.slice(0, -1), 2));
    const late = applySessionLogPage(state, page(all, 1), undefined, { box: true });
    expect(late).toBe(state);
    state = applySessionLogPage(state, page(all.slice(0, -1), 2));
    expect(ids(state)).toEqual(all.slice(0, -1).map((m) => m.message_id));
  });

  test('an older page settles up to its before_seq: a deleted message just below the cursor leaves', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all));
    const gone = all[4]!;
    state = applySessionLogPage(state, { ...page(all.slice(0, 4)), has_more: false }, all[5]!.seq);
    expect(ids(state)).toEqual(all.filter((m) => m !== gone).map((m) => m.message_id));
  });

  test('a lagging page still settles a deleted message inside its own span', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all));
    const gone = all[6]!;
    state = applySessionLogPage(state, { ...page(all.slice(4, -4).filter((m) => m !== gone)), has_more: true });
    expect(ids(state)).toEqual(all.filter((m) => m !== gone).map((m) => m.message_id));
  });

  test('an empty page removes nothing: a log the API has not stored yet is not a deletion', () => {
    const all = rootMessages();
    const state = applySessionLogPage(applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all)), page([]));
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
  });

  test('a queued prompt (the box page\'s provisional seq): the API page never holds one and keeps it; the box page that lacks it settles it', () => {
    const all = rootMessages();
    const queued = { ...all[0]!, message_id: 'msg_queued', seq: Number.MAX_SAFE_INTEGER };
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([...all, queued]), undefined, { box: true });
    state = applySessionLogPage(state, page(all));
    expect(ids(state)).toContain('msg_queued');
    state = applySessionLogPage(state, page(all), undefined, { box: true });
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
  });

  test('a prompt the stream put at its queued seq moves to its real seq when a page holds it there (its relive frame was lost)', () => {
    const all = rootMessages();
    const prompt = all.find((m) => m.role === 'user')!;
    const before = all.filter((m) => m.seq < prompt.seq);
    // The stream put the prompt while it waited behind a running turn; the frame that put it
    // again at its real seq never arrived.
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(before));
    state = applySessionLogEvent(state, ev('log.message', { rev: 5, message: { ...prompt, seq: Number.MAX_SAFE_INTEGER } }));
    expect(ids(state).at(-1)).toBe(prompt.message_id);
    for (const box of [false, true]) {
      const settled = applySessionLogPage(state, page(all), undefined, box ? { box } : undefined);
      expect(ids(settled)).toEqual(all.map((m) => m.message_id));
      expect(settled.messages[ROOT]!.find((m) => m.message_id === prompt.message_id)!.seq).toBe(prompt.seq);
      // Its rev stays: a late queued put cannot move it back.
      expect(applySessionLogEvent(settled, ev('log.message', { rev: 5, message: { ...prompt, seq: Number.MAX_SAFE_INTEGER } }))).toBe(settled);
    }
    // A box page that still holds it queued leaves it queued.
    const waiting = applySessionLogPage(state, page([...before, { ...prompt, seq: Number.MAX_SAFE_INTEGER }]), undefined, { box: true });
    expect(ids(waiting).at(-1)).toBe(prompt.message_id);
  });

  test('an older page of an older generation changes nothing either', () => {
    const all = rootMessages();
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all.slice(0, -1), 2));
    expect(applySessionLogPage(state, { ...page(all, 1), has_more: false }, all.at(-1)!.seq + 1)).toBe(state);
    expect(isStaleSessionLogPage(state, page(all, 1))).toBe(true);
    expect(isStaleSessionLogPage(state, page(all, 2))).toBe(false);
  });

  test('a state held from before pageGenerations existed still takes a page', () => {
    const { pageGenerations: _p, ...legacy } = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page());
    const state = applySessionLogPage(legacy as SessionLogState, page(rootMessages().slice(0, -1)));
    expect(ids(state)).toEqual(rootMessages().map((m) => m.message_id));
  });

  test('a reply still streaming after a lagging page\'s tail stays; a page that reaches past it settles it', () => {
    const all = rootMessages();
    const streaming = { ...all.at(-1)!, message_id: 'msg_streaming', seq: all.at(-1)!.seq + 1, status: 'streaming' as const };
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([...all, streaming]));
    state = applySessionLogPage(state, page(all));
    expect(ids(state)).toEqual([...all, streaming].map((m) => m.message_id));
    const later = { ...all[0]!, message_id: 'msg_later', seq: streaming.seq + 1 };
    state = applySessionLogPage(state, page([...all, later]));
    expect(ids(state)).toEqual([...all, later].map((m) => m.message_id));
  });

  test('a lagging page\'s streaming copy of a reply never replaces the finished one a fresher page delivered', () => {
    const all = rootMessages();
    const reply = all.at(-1)!;
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(all));
    const partial = { ...reply, status: 'streaming' as const, blocks: [{ type: 'text', id: 'b0', text: 'half' } as TextBlock] };
    state = applySessionLogPage(state, page([...all.slice(0, -1), partial]));
    expect(state.messages[ROOT]!.at(-1)).toEqual(reply);
  });

  test('ignores a message that fails validation', () => {
    const messages = rootMessages();
    (messages[1] as Record<string, unknown>).seq = 'x';
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(messages));
    expect(ids(state)).toHaveLength(messages.length - 1);
  });
});

describe('older (has_more): the oldest page read decides', () => {
  const window = (messages: SessionLogMessage[], has_more: boolean, thread = ROOT) => ({ ...page(messages), thread_id: thread, has_more });
  test('undefined before any page of the thread; the first page answers its has_more', () => {
    const all = rootMessages();
    expect(EMPTY_SESSION_LOG_STATE.older[ROOT]).toBeUndefined();
    expect(applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all.slice(4), true)).older[ROOT]).toBe(true);
    expect(applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all, false)).older[ROOT]).toBe(false);
  });

  test('an older page answers for the thread; the newest page read again does not undo it', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all.slice(4), true));
    state = applySessionLogPage(state, window(all.slice(0, 4), false), all[4]!.seq);
    expect(state.older[ROOT]).toBe(false);
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
    // A reconnect reads the newest page again: it still says has_more, but the thread is whole.
    state = applySessionLogPage(state, window(all.slice(4), true));
    expect(state.older[ROOT]).toBe(false);
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
  });

  test('an older page settles only below its before_seq: a deleted older message leaves, newer ones stay', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all, false));
    const gone = all[1]!;
    state = applySessionLogPage(state, window(all.slice(0, 4).filter((m) => m !== gone), false), all[4]!.seq);
    expect(ids(state)).toEqual(all.filter((m) => m !== gone).map((m) => m.message_id));
  });

  // Replies missing, the person's own old messages at the bottom (KRTX-4973). The device's saved
  // copy is the page of the last open; a re-open applies it, then the newest page. With more than a
  // page of messages since, the two never meet: everything between them was missing for good, and
  // older pages were read only below the saved copy, so nothing ever filled the hole.
  test('a newest page that reaches no held message: the held messages leave and older pages are offered', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all.slice(0, 4), false));
    state = applySessionLogPage(state, window(all.slice(10), true));
    expect(ids(state)).toEqual(all.slice(10).map((m) => m.message_id));
    expect(state.older[ROOT]).toBe(true);
    // Scrolling up reads the page before the window: the history is whole again.
    state = applySessionLogPage(state, window(all.slice(0, 10), false), all[10]!.seq);
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
    expect(state.older[ROOT]).toBe(false);
  });

  test('a stream-put message below such a page leaves too, and the older page brings it back', () => {
    const all = rootMessages();
    let state = EMPTY_SESSION_LOG_STATE;
    for (const [i, m] of all.slice(0, 4).entries()) state = applySessionLogEvent(state, ev('log.message', { rev: i + 1, message: m }));
    state = applySessionLogPage(state, window(all.slice(10), true));
    expect(ids(state)).toEqual(all.slice(10).map((m) => m.message_id));
    state = applySessionLogPage(state, window(all.slice(0, 10), false), all[10]!.seq);
    expect(ids(state)).toEqual(all.map((m) => m.message_id));
  });

  test('a queued prompt is no position: it stays when such a page drops the messages below it', () => {
    const all = rootMessages();
    const queued = { ...all[0]!, message_id: 'msg_queued', seq: Number.MAX_SAFE_INTEGER };
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all.slice(0, 4), false));
    state = applySessionLogEvent(state, ev('log.message', { rev: 1, message: queued }));
    state = applySessionLogPage(state, window(all.slice(10), true));
    expect(ids(state)).toEqual([...all.slice(10).map((m) => m.message_id), 'msg_queued']);
  });

  test('per thread: a child page leaves the root answer alone', () => {
    const all = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, window(all.slice(4), true));
    state = applySessionLogPage(state, window([], false, CHILD));
    expect(state.older[ROOT]).toBe(true);
    expect(state.older[CHILD]).toBe(false);
  });
});

describe('applySessionLogEvent', () => {
  test('log.message: a put inserts by seq and a higher rev replaces it', () => {
    const [a, b, c] = rootMessages();
    let state = EMPTY_SESSION_LOG_STATE;
    state = applySessionLogEvent(state, ev('log.message', { rev: 3, message: c }));
    state = applySessionLogEvent(state, ev('log.message', { rev: 1, message: a }));
    state = applySessionLogEvent(state, ev('log.message', { rev: 2, message: b }));
    expect(ids(state)).toEqual([a!.message_id, b!.message_id, c!.message_id]);
    const newer = { ...b!, status: 'error' as const };
    state = applySessionLogEvent(state, ev('log.message', { rev: 5, message: newer }));
    expect(state.messages[ROOT]![1]!.status).toBe('error');
    expect(state.revs[b!.message_id]).toBe(5);
  });

  test('log.message: an equal or lower rev changes nothing, and returns the same state', () => {
    const [a] = rootMessages();
    const state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.message', { rev: 7, message: a }));
    expect(applySessionLogEvent(state, ev('log.message', { rev: 7, message: { ...a!, status: 'error' } }))).toBe(state);
    expect(applySessionLogEvent(state, ev('log.message', { rev: 6, message: { ...a!, status: 'error' } }))).toBe(state);
  });

  test('log.message: a tombstone deletes the message; a lower-rev put does not revive it', () => {
    const [a, b] = rootMessages();
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([a!, b!]));
    state = applySessionLogEvent(state, ev('log.message', { message_id: a!.message_id, rev: 20 }));
    expect(ids(state)).toEqual([b!.message_id]);
    expect(applySessionLogEvent(state, ev('log.message', { rev: 19, message: a }))).toBe(state);
    state = applySessionLogEvent(state, ev('log.message', { rev: 21, message: a }));
    expect(ids(state)).toEqual([a!.message_id, b!.message_id]);
  });

  test('log.message: an invalid record or payload changes nothing', () => {
    const state = loaded();
    const [a] = rootMessages();
    expect(applySessionLogEvent(state, ev('log.message', { rev: 99, message: { ...a!, role: 'tool' } }))).toBe(state);
    expect(applySessionLogEvent(state, ev('log.message', { rev: 'x', message: a }))).toBe(state);
    expect(applySessionLogEvent(state, ev('log.message', null))).toBe(state);
  });

  test('log.thread upserts a thread head; an invalid one changes nothing', () => {
    const { messages: _m, ...head } = structuredClone(log.threads[1]!);
    let state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.thread', head));
    expect(state.threads[CHILD]).toEqual(head);
    state = applySessionLogEvent(state, ev('log.thread', { ...head, title: 'renamed' }));
    expect(state.threads[CHILD]!.title).toBe('renamed');
    expect(applySessionLogEvent(state, ev('log.thread', { ...head, thread_id: 5 }))).toBe(state);
  });

  test('log.state merges the session fields; an older generation changes nothing', () => {
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(rootMessages(), 2));
    state = applySessionLogEvent(state, ev('log.state', { generation: 2, session: { title: 'A new title' } }));
    expect(state.session.title).toBe('A new title');
    expect(state.session.session_id).toBe(log.session_id);
    expect(applySessionLogEvent(state, ev('log.state', { generation: 1, session: { title: 'zombie' } }))).toBe(state);
    state = applySessionLogEvent(state, ev('log.state', { generation: 3, session: { title: 'next box' } }));
    expect(state.generation).toBe(3);
    expect(state.session.title).toBe('next box');
  });

  test('log.block.delta appends to a text or reasoning block by block id, nothing else', () => {
    // kortixd puts a streaming record before the first delta of a message: the text and reasoning
    // targets stream. A finished record takes no delta (F-012).
    const streamed = rootMessages();
    for (const kind of ['text', 'reasoning'] as const) {
      const m = streamed.find((x) => x.blocks.some((b) => b.type === kind));
      if (m) m.status = 'streaming';
    }
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(streamed));
    const messages = state.messages[ROOT]!;
    const target = messages.find((m) => m.blocks.some((b) => b.type === 'text'))!;
    const block = target.blocks.find((b) => b.type === 'text') as TextBlock;
    const next = applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: target.message_id, block_id: block.id, delta: ' more' }));
    const updated = next.messages[ROOT]!.find((m) => m.message_id === target.message_id)!;
    expect((updated.blocks.find((b) => b.id === block.id) as TextBlock).text).toBe(`${block.text} more`);
    // Copy on write: the old state is untouched, and every other message keeps its identity.
    expect(block.text).not.toEndWith(' more');
    for (const m of next.messages[ROOT]!) if (m.message_id !== target.message_id) expect(messages).toContain(m);

    const reasoningMessage = messages.find((m) => m.blocks.some((b) => b.type === 'reasoning'));
    if (reasoningMessage) {
      const r = reasoningMessage.blocks.find((b) => b.type === 'reasoning')!;
      const after = applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: reasoningMessage.message_id, block_id: r.id, delta: '!' }));
      expect((after.messages[ROOT]!.find((m) => m.message_id === reasoningMessage.message_id)!.blocks.find((b) => b.id === r.id) as TextBlock).text).toEndWith('!');
    }
    const tool = messages.find((m) => m.blocks.some((b) => b.type === 'tool_call'))!;
    const toolBlock = tool.blocks.find((b) => b.type === 'tool_call')!;
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: tool.message_id, block_id: toolBlock.id, delta: 'x' }))).toBe(state);
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: 'msg_none', block_id: 'b0', delta: 'x' }))).toBe(state);
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: target.message_id, block_id: 'b_none', delta: 'x' }))).toBe(state);
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: target.message_id, block_id: block.id }))).toBe(state);
  });

  test('a streaming put takes the following deltas; the higher-rev final put replaces it', () => {
    const [user, reply] = rootMessages();
    const streaming: SessionLogMessage = {
      ...reply!, status: 'streaming', completed_at: null, finish: null,
      blocks: [{ type: 'text', id: 'b0', text: '' } as TextBlock],
    };
    let state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.message', { rev: 1, message: user }));
    state = applySessionLogEvent(state, ev('log.message', { rev: 2, message: streaming }));
    for (const delta of ['Hel', 'lo']) {
      state = applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: reply!.message_id, block_id: 'b0', delta }));
    }
    const live = state.messages[ROOT]!.find((m) => m.message_id === reply!.message_id)!;
    expect(live.status).toBe('streaming');
    expect((live.blocks[0] as TextBlock).text).toBe('Hello');
    state = applySessionLogEvent(state, ev('log.message', { rev: 3, message: reply }));
    expect(state.messages[ROOT]!.find((m) => m.message_id === reply!.message_id)).toEqual(reply!);
    // A late delta for a block the final record no longer has changes nothing.
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: reply!.message_id, block_id: 'b_gone', delta: 'x' }))).toBe(state);
  });

  test('a delta finds its streaming reply before a queued prompt', () => {
    const [user, reply] = rootMessages();
    if (!user || !reply) throw new Error('Missing fixture turn');
    const streaming: SessionLogMessage = {
      ...reply, status: 'streaming', completed_at: null, finish: null,
      blocks: [{ type: 'text', id: 'b0', text: 'Hel' }],
    };
    const queued = { ...user, seq: Number.MAX_SAFE_INTEGER };
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([streaming, queued]));
    const next = applySessionLogEvent(state, ev('log.block.delta', {
      thread_id: ROOT, message_id: reply.message_id, block_id: 'b0', delta: 'lo',
    }));
    expect(next.messages[ROOT]?.[0]?.blocks[0]).toMatchObject({ text: 'Hello' });
    expect(next.messages[ROOT]?.[1]).toBe(queued);
    expect(state.messages[ROOT]?.[0]?.blocks[0]).toMatchObject({ text: 'Hel' });
  });

  test('F-012: a streaming record whose final put was lost yields to the finished record of a page read at the turn end', () => {
    const [user, reply] = rootMessages();
    const streaming: SessionLogMessage = {
      ...reply!, status: 'streaming', completed_at: null, finish: null,
      blocks: [{ type: 'text', id: 'b0', text: 'partial' } as TextBlock],
    };
    let state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.message', { rev: 1, message: user }));
    state = applySessionLogEvent(state, ev('log.message', { rev: 2, message: streaming }));
    // A page read mid-turn that still holds the streaming record changes nothing the stream holds.
    state = applySessionLogPage(state, page([user!, { ...streaming, blocks: [{ type: 'text', id: 'b0', text: 'part' } as TextBlock] }]));
    expect((state.messages[ROOT]!.find((m) => m.message_id === reply!.message_id)!.blocks[0] as TextBlock).text).toBe('partial');
    // The final put never arrives; the page read at the turn end holds the finished reply.
    state = applySessionLogPage(state, page([user!, reply!]));
    expect(state.messages[ROOT]!.find((m) => m.message_id === reply!.message_id)).toEqual(reply!);
    // Its rev stays: an older streaming put that arrives late cannot revive the partial text.
    expect(applySessionLogEvent(state, ev('log.message', { rev: 2, message: streaming }))).toBe(state);
    // A finished message never streams again (pi streams a message once): a delayed streaming put,
    // even at a higher rev, changes nothing.
    expect(applySessionLogEvent(state, ev('log.message', { rev: 3, message: streaming }))).toBe(state);
    // A delta sent before the turn end can land after the page (runtime frames are coalesced,
    // control frames are not): the finished record already holds its text.
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: reply!.message_id, block_id: (reply!.blocks[0] as TextBlock).id, delta: 'e' }))).toBe(state);
    // A finished correction and a tombstone still apply.
    const corrected = { ...reply!, blocks: [{ type: 'text', id: 'b1', text: 'corrected' } as TextBlock] };
    const after = applySessionLogEvent(state, ev('log.message', { rev: 4, message: corrected }));
    expect((after.messages[ROOT]!.find((m) => m.message_id === reply!.message_id)!.blocks[0] as TextBlock).text).toBe('corrected');
    expect(ids(applySessionLogEvent(after, ev('log.message', { message_id: reply!.message_id, rev: 5 })))).not.toContain(reply!.message_id);
  });

  test('F-012: the streaming put was missed too: the finished page record takes no late delta', () => {
    const [user, reply] = rootMessages();
    const block = reply!.blocks.find((b) => b.type === 'text') as TextBlock;
    // Every frame of the reply was missed, then the turn-end page holds it finished, with no rev.
    const state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([user!, reply!]));
    // A delta queued before the turn end and applied after the page changes nothing.
    expect(applySessionLogEvent(state, ev('log.block.delta', { thread_id: ROOT, message_id: reply!.message_id, block_id: block.id, delta: 'e' }))).toBe(state);
  });

  test('a delta for a message the store does not hold builds no placeholder', () => {
    const state = applySessionLogEvent(EMPTY_SESSION_LOG_STATE, ev('log.block.delta', { thread_id: ROOT, message_id: 'msg_x', block_id: 'b0', delta: 'x' }));
    expect(state).toBe(EMPTY_SESSION_LOG_STATE);
  });

  test('another event type changes nothing', () => {
    const state = loaded();
    expect(applySessionLogEvent(state, ev('message.updated', { info: {} }))).toBe(state);
  });
});

describe('selectSessionLog / selectSessionLogThread', () => {
  test('null until the session record is known', () => {
    expect(selectSessionLog(EMPTY_SESSION_LOG_STATE)).toBeNull();
    expect(selectSessionLogThread(EMPTY_SESSION_LOG_STATE)).toBeNull();
  });

  test('assemble the records, memoized on the state', () => {
    const state = applySessionLogEvent(loaded(), ev('log.message', { rev: 1, message: log.threads[1]!.messages[0] }));
    const assembled = selectSessionLog(state)!;
    expect(assembled.session_id).toBe(log.session_id);
    expect(assembled.threads.map((t) => t.thread_id)).toEqual([ROOT, CHILD]);
    expect(assembled.threads[0]!.messages).toEqual(log.threads[0]!.messages);
    expect(assembled.threads[1]!.messages).toEqual([log.threads[1]!.messages[0]!]);
    expect(selectSessionLog(state)).toBe(assembled);
    expect(selectSessionLogThread(state)).toBe(assembled.threads[0]!);
    expect(selectSessionLogThread(state, CHILD)).toBe(assembled.threads[1]!);
    expect(selectSessionLogThread(state, 'ses_none')).toBeNull();
  });
});

describe('trimSessionLogThread: a long thread keeps its newest messages in memory', () => {
  const template = rootMessages()[0]!;
  const many = (count: number): SessionLogMessage[] =>
    Array.from({ length: count }, (_, index) => ({
      ...structuredClone(template),
      message_id: `msg_trim${String(index).padStart(6, '0')}`,
      role: index % 2 ? 'assistant' : 'user',
      seq: index + 1,
    }));
  const held = (count: number) => applySessionLogPage(EMPTY_SESSION_LOG_STATE, page(many(count)));

  test('the newest messages stay, from the start of a turn, and the older ones are offered again', () => {
    const state = held(100);
    const trimmed = trimSessionLogThread(state, ROOT, 11);
    // 11 from the end is an assistant reply: its prompt stays with it.
    expect(ids(trimmed)).toEqual(ids(state).slice(-12));
    expect(trimmed.messages[ROOT]![0]!.role).toBe('user');
    expect(trimmed.older[ROOT]).toBe(true);
  });

  test('an older page read after a trim puts the dropped messages back, the streamed ones too', () => {
    const all = many(20);
    let state = held(20);
    state = applySessionLogEvent(state, ev('log.message', { rev: 5, message: { ...all[3]! } }));
    const trimmed = trimSessionLogThread(state, ROOT, 10);
    expect(Object.keys(trimmed.revs)).toEqual([]);
    const back = applySessionLogPage(trimmed, page(all.slice(0, 10)), 11);
    expect(ids(back)).toEqual(ids(state));
    expect(back.older[ROOT]).toBe(false);
  });

  test('a queued prompt is not counted and never leaves; a tombstone keeps its rev', () => {
    const queued = { ...structuredClone(template), message_id: 'msg_queued', seq: Number.MAX_SAFE_INTEGER };
    let state = applySessionLogPage(EMPTY_SESSION_LOG_STATE, page([...many(20), queued]));
    state = applySessionLogEvent(state, ev('log.message', { rev: 7, message_id: 'msg_gone' }));
    const trimmed = trimSessionLogThread(state, ROOT, 4);
    expect(ids(trimmed)).toEqual([...ids(state).slice(16, 20), 'msg_queued']);
    expect(trimmed.revs).toEqual({ msg_gone: 7 });
  });

  test('a thread within the limit, or an unknown thread, keeps the same state', () => {
    const state = held(10);
    expect(trimSessionLogThread(state, ROOT, 10)).toBe(state);
    expect(trimSessionLogThread(state, 'missing', 1)).toBe(state);
  });
});
