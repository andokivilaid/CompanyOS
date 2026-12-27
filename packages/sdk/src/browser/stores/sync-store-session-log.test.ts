import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Event as RuntimeEvent, Message, Part } from '../../core/runtime/runtime-types';
import type { SessionLogPage } from '../../core/session-log/source';
import type { SessionLog, TextBlock } from '../../core/session-log/types';
import { selectSessionLog, selectSessionLogThread } from '../../core/session-log/store';
import { toV1 } from '../../core/session-log/v1';
import { sessionLogRowsFor, sessionLogThreadWithV1Rows } from '../../core/session-log/v1-view';
import { selectSessionRows } from '../../react/session-transcript-subscription';
import { createEventCoalescer } from '../../core/stream/event-attempt';
import { useSyncStore } from './sync-store';

const log: SessionLog = JSON.parse(readFileSync(join(import.meta.dir, '../../../../api-contract/src/__tests__/fixtures/session-log/golden21.v2.json'), 'utf8'));
const ROOT = log.threads[0]!.thread_id;
// As `fromV1` marks a converted thread; the v1 hooks read only such a thread through `toV1`.
for (const t of log.threads) t.ext = { opencode: { version: 'kortix.transcript.v1', native_id: t.thread_id } };
// The deltas below stream into the first text message: kortixd puts a streaming record before the
// first delta of a message, and a finished record takes no delta (F-012).
log.threads[0]!.messages.find((x) => x.blocks.some((b) => b.type === 'text'))!.status = 'streaming';
const SESSION = 'kses_log_1';

function page(): SessionLogPage {
  const { threads, ...session } = structuredClone(log);
  return { session, generation: 1, threads: threads.map(({ messages: _m, ...head }) => head), thread_id: threads[0]!.thread_id, messages: threads[0]!.messages, has_more: false };
}
const ev = (type: string, properties: unknown, id?: string) => ({ type, properties, ...(id && { id }) }) as unknown as RuntimeEvent;
const store = () => useSyncStore.getState();
const textTarget = () => {
  const m = log.threads[0]!.messages.find((x) => x.blocks.some((b) => b.type === 'text'))!;
  return { m, b: m.blocks.find((b) => b.type === 'text') as TextBlock };
};
const textOf = (messageId: string, blockId: string) =>
  (store().sessionLogs[SESSION]!.messages[ROOT]!.find((x) => x.message_id === messageId)!.blocks.find((b) => b.id === blockId) as TextBlock).text;

beforeEach(() => store().reset());

describe('sync store: the session log', () => {
  test('applySessionLogPage keeps one session log per Kortix session', () => {
    store().applySessionLogPage(SESSION, page());
    expect(store().sessionLogs[SESSION]!.messages[ROOT]!.map((m) => m.message_id)).toEqual(log.threads[0]!.messages.map((m) => m.message_id));
    expect(store().sessionLogs.other).toBeUndefined();
  });

  test('applyEvent leaves log.* frames alone: the stream that knows its session applies them', () => {
    store().applySessionLogPage(SESSION, page());
    const before = store().sessionLogs;
    const { m, b } = textTarget();
    store().applyEvent(ev('log.block.delta', { thread_id: ROOT, message_id: m.message_id, block_id: b.id, delta: 'x' }));
    store().applyEvent(ev('log.message', { message_id: m.message_id, rev: 99 }));
    expect(store().sessionLogs).toBe(before);
  });

  test('applySessionLogEvent applies log.message, log.thread, and a log.state patch without a session id', () => {
    store().applySessionLogPage(SESSION, page());
    const first = log.threads[0]!.messages[0]!;
    store().applySessionLogEvent(SESSION, ev('log.message', { message_id: first.message_id, rev: 5 }) as never);
    expect(store().sessionLogs[SESSION]!.messages[ROOT]!.some((x) => x.message_id === first.message_id)).toBe(false);
    const { messages: _m, ...head } = log.threads[0]!;
    store().applySessionLogEvent(SESSION, ev('log.thread', { ...head, title: 'Renamed thread' }) as never);
    expect(store().sessionLogs[SESSION]!.threads[ROOT]!.title).toBe('Renamed thread');
    store().applySessionLogEvent(SESSION, ev('log.state', { generation: 2, session: { title: 'Renamed session' } }) as never);
    expect(store().sessionLogs[SESSION]!.session.title).toBe('Renamed session');
  });

  test('a redelivered log.block.delta (same event id) appends once, and it counts as runtime activity', () => {
    store().applySessionLogPage(SESSION, page());
    const { m, b } = textTarget();
    const frame = ev('log.block.delta', { thread_id: ROOT, message_id: m.message_id, block_id: b.id, delta: '!' }, 'evt_1') as never;
    store().applySessionLogEvent(SESSION, frame);
    store().applySessionLogEvent(SESSION, frame);
    expect(textOf(m.message_id, b.id)).toBe(`${b.text}!`);
    expect(store().sessionActivityAt[ROOT]).toBeGreaterThan(0);
  });

  test('a page whose session record has no session_id gets the Kortix session id it was read for', () => {
    const p = page();
    delete (p.session as Record<string, unknown>).session_id;
    store().applySessionLogPage(SESSION, p);
    expect(store().sessionLogs[SESSION]!.session.session_id).toBe(SESSION);
  });

  test('applySessionLogEvent names the session explicitly, before any page', () => {
    const first = log.threads[0]!.messages[0]!;
    store().applySessionLogEvent(SESSION, ev('log.message', { rev: 1, message: first }) as never);
    expect(store().sessionLogs[SESSION]!.messages[ROOT]).toEqual([first]);
  });

  test('dropSessionLog and reset forget it', () => {
    store().applySessionLogPage(SESSION, page());
    store().dropSessionLog(SESSION);
    expect(store().sessionLogs[SESSION]).toBeUndefined();
    store().applySessionLogPage(SESSION, page());
    store().reset();
    expect(store().sessionLogs).toEqual({});
  });
});

describe('selectSessionRows: the v1 hooks read the session log through toV1', () => {
  const v1 = () => toV1({ ...log, threads: [log.threads[0]!] }).rows.map((r) => ({ info: r.info as unknown as Message, parts: r.parts as unknown as Part[] }));

  test('without a session log: the v1 store rows, unchanged', () => {
    const user = { id: 'msg_v1', sessionID: ROOT, role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } } as Message;
    store().hydrate(ROOT, [{ info: user, parts: [] }]);
    const rows = selectSessionRows(store(), ROOT);
    expect(rows.map((r) => r.info.id)).toEqual(['msg_v1']);
    expect(selectSessionRows(store(), ROOT)).toBe(rows);
  });

  test('a thread without the kortix.transcript.v1 ext (pi): toV1 of it, as for a fromV1 thread', () => {
    const native = page();
    for (const t of native.threads) delete t.ext;
    store().applySessionLogPage(SESSION, native);
    const rows = selectSessionRows(store(), ROOT);
    expect(rows.map((r) => r.info.id)).toEqual(v1().map((r) => r.info.id));
  });

  test('with a session log holding the thread: toV1 of it, the same array until something changes', () => {
    store().applySessionLogPage(SESSION, page());
    const rows = selectSessionRows(store(), ROOT);
    expect(rows).toEqual(v1());
    expect(selectSessionRows(store(), ROOT)).toBe(rows);
    const { m, b } = textTarget();
    store().applySessionLogEvent(SESSION, ev('log.block.delta', { thread_id: ROOT, message_id: m.message_id, block_id: b.id, delta: '?' }) as never);
    const after = selectSessionRows(store(), ROOT);
    expect(after).not.toBe(rows);
    const part = after.find((r) => r.info.id === m.message_id)!.parts.find((p) => p.id === b.id) as { text: string };
    expect(part.text).toBe(`${b.text}?`);
  });
});

// KRTX-4973: an idle send paints an optimistic stub (no time: "the newest thing the user did").
// The log hid it while it held the same id. A re-open whose newest page started after it let go
// of that id, and the stub came back below every reply, without its own: the person's old
// messages piled up at the bottom of the chat until a hard refresh.
describe('an optimistic send the session log held', () => {
  const shown = () => {
    const s = store();
    const state = s.sessionLogs[SESSION]!;
    const thread = selectSessionLogThread(state)!;
    return sessionLogThreadWithV1Rows(state, thread, selectSessionRows(s, thread.thread_id), (id) => s.optimisticEchoOf(thread.thread_id, id)).messages.map((m) => m.message_id);
  };
  const sent = () => log.threads[0]!.messages.find((m) => m.role === 'user' && m.seq > 4)!;
  const after = (seq: number): SessionLogPage => ({ ...page(), messages: page().messages.filter((m) => m.seq > seq + 2), has_more: true });
  const paint = (id: string) => {
    store().optimisticAdd(ROOT, { id, sessionID: ROOT, role: 'user', time: {} } as unknown as Message, [{ id: `prt_${id}`, sessionID: ROOT, messageID: id, type: 'text', text: 'sent here' } as Part]);
    store().markOptimisticInboxBacked(ROOT, id);
  };

  test('does not come back when a re-open\'s newest page starts after it (page put)', () => {
    const x = sent();
    paint(x.message_id);
    store().applySessionLogPage(SESSION, page());
    expect(shown().filter((id) => id === x.message_id)).toHaveLength(1);
    store().dropSessionLog(SESSION);
    store().applySessionLogPage(SESSION, after(x.seq));
    expect(shown()).not.toContain(x.message_id);
  });

  test('does not come back after the stream put it either', () => {
    const x = sent();
    paint(x.message_id);
    store().applySessionLogPage(SESSION, { ...page(), messages: page().messages.filter((m) => m.seq < x.seq) });
    store().applySessionLogEvent(SESSION, ev('log.message', { rev: 7, message: x }) as never);
    store().dropSessionLog(SESSION);
    store().applySessionLogPage(SESSION, after(x.seq));
    expect(shown()).not.toContain(x.message_id);
  });

  test('a re-minted echo: the log held the echo id, the stub painted under the wire id does not come back', () => {
    const x = sent();
    paint('msg_wire_x');
    store().registerOptimisticEcho(ROOT, 'msg_wire_x', x.message_id);
    store().applySessionLogPage(SESSION, page());
    store().dropSessionLog(SESSION);
    store().applySessionLogPage(SESSION, after(x.seq));
    expect(shown()).not.toContain('msg_wire_x');
    expect(shown()).not.toContain(x.message_id);
  });

  test('a send the log has not held yet still shows, at the bottom', () => {
    store().applySessionLogPage(SESSION, page());
    paint('msg_not_logged');
    expect(shown().at(-1)).toBe('msg_not_logged');
  });
});

// KRTX-2880: a streamed delta costs work proportional to what it changed, not to the transcript.
describe('session log: per-delta work (KRTX-2880)', () => {
  const delta = (messageId: string, blockId: string, text: string, id?: string) =>
    ev('log.block.delta', { thread_id: ROOT, message_id: messageId, block_id: blockId, delta: text }, id) as never;

  test('a delta keeps the identity of every thread it did not touch', () => {
    store().applySessionLogPage(SESSION, page());
    const CHILD = log.threads[1]!.thread_id;
    const before = store().sessionLogs[SESSION]!;
    const child = selectSessionLogThread(before, CHILD)!;
    const root = selectSessionLogThread(before, ROOT)!;
    const { m, b } = textTarget();
    store().applySessionLogEvent(SESSION, delta(m.message_id, b.id, '!'));
    const after = store().sessionLogs[SESSION]!;
    expect(after).not.toBe(before);
    expect(selectSessionLogThread(after, CHILD)).toBe(child);
    expect(selectSessionLogThread(after, ROOT)).not.toBe(root);
    expect(selectSessionLog(after)!.threads.find((t) => t.thread_id === ROOT)!.messages).toBe(after.messages[ROOT]!);
  });

  test('a coalesced log.block.delta applies each wire frame once, in one store update', () => {
    store().applySessionLogPage(SESSION, page());
    const { m, b } = textTarget();
    const wire = Array.from({ length: 40 }, (_, i) => delta(m.message_id, b.id, `w${i} `, `evt_${i}`) as { id: string; type: string; properties: { delta: string } });
    // The first two already arrived on their own: a redelivery inside the run is skipped.
    store().applySessionLogEvent(SESSION, wire[0] as never);
    store().applySessionLogEvent(SESSION, wire[1] as never);
    let updates = 0;
    const unsubscribe = useSyncStore.subscribe((next, prev) => {
      if (next.sessionLogs !== prev.sessionLogs) updates++;
    });
    const last = wire[wire.length - 1]!;
    store().applySessionLogEvent(SESSION, { ...last, properties: { ...last.properties, delta: wire.map((e) => e.properties.delta).join('') }, coalesced: wire } as never);
    unsubscribe();
    expect(textOf(m.message_id, b.id)).toBe(b.text + wire.map((e) => e.properties.delta).join(''));
    expect(updates).toBe(1);
  });

  test('a burst scans the thread once, even on replay or with repeated wire ids', () => {
    const { m, b } = textTarget();
    const queue = createEventCoalescer(
      { now: Date.now, setTimeout, clearTimeout },
      (event) => store().applySessionLogEvent(SESSION, event),
    );
    const burst = () => {
      for (const id of ['A', 'A', 'B', 'C']) queue.push(delta(m.message_id, b.id, id, id));
      queue.flush();
    };
    burst(); // No target yet. These ids must still be accepted on replay.
    const initial = page();
    // Count visits to a later record that survives every immutable update.
    const last = initial.messages.at(-1);
    if (!last || last.message_id === m.message_id) throw new Error('Missing fixture tail');
    const id = last.message_id;
    let reads = 0;
    Object.defineProperty(last, 'message_id', { enumerable: true, get() { reads++; return id; } });
    store().applySessionLogPage(SESSION, initial);
    reads = 0;
    burst();
    expect(reads).toBe(1);
    expect(textOf(m.message_id, b.id)).toBe(`${b.text}ABC`);
    const before = store().sessionLogs;
    reads = 0;
    burst();
    expect(reads).toBe(1);
    expect(store().sessionLogs).toBe(before);
    queue.push(delta(m.message_id, b.id, 'D'));
    queue.push(delta(m.message_id, b.id, 'E'));
    queue.flush();
    expect(textOf(m.message_id, b.id)).toBe(`${b.text}ABCDE`);
  });

  test('an invalid block in a mixed run cannot consume an id or redirect text', () => {
    store().applySessionLogPage(SESSION, page());
    const { m, b } = textTarget();
    const wire = [delta(m.message_id, 'missing', 'wrong', 'one'), delta(m.message_id, b.id, 'ok', 'one')];
    store().applySessionLogEvent(SESSION, { type: 'log.block.delta', coalesced: wire, properties: {} } as never);
    expect(textOf(m.message_id, b.id)).toBe(`${b.text}ok`);
  });

  test('golden: the rows after every streamed frame equal a from-scratch conversion of the same state', () => {
    store().applySessionLogPage(SESSION, page());
    // A v1 row the log does not hold (an optimistic send) joins the rows.
    const user = { id: 'msg_zzz_optimistic', sessionID: ROOT, role: 'user', time: { created: 4_102_444_800_000 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } } as Message;
    store().hydrate(ROOT, [{ info: user, parts: [] }]);
    const targets = log.threads[0]!.messages.flatMap((m) => m.blocks.filter((b) => b.type === 'text' || b.type === 'reasoning').map((b) => ({ m, b })));
    expect(targets.length).toBeGreaterThan(1);
    const fresh = () => {
      const s = store();
      const v1Rows = s.buildSessionMessages(ROOT, s.messages[ROOT], s.parts);
      return sessionLogRowsFor(structuredClone(s.sessionLogs), ROOT, structuredClone(v1Rows));
    };
    let previous = selectSessionRows(store(), ROOT);
    expect(previous).toEqual(fresh());
    for (let i = 0; i < 60; i++) {
      const { m, b } = targets[i % targets.length]!;
      store().applySessionLogEvent(SESSION, delta(m.message_id, b.id, `·${i}`, `evt_g${i}`));
      if (i === 30) {
        // A put of a streamed message and a new message mid-stream take the full path.
        const held = store().sessionLogs[SESSION]!.messages[ROOT]!.find((x) => x.message_id === m.message_id)!;
        store().applySessionLogEvent(SESSION, ev('log.message', { rev: 10_000, message: { ...held } }) as never);
        const last = log.threads[0]!.messages.at(-1)!;
        store().applySessionLogEvent(SESSION, ev('log.message', { rev: 10_001, message: { ...last, message_id: 'msg_zzz_new', seq: last.seq + 1 } }) as never);
      }
      const rows = selectSessionRows(store(), ROOT);
      expect(rows).toEqual(fresh());
      // A row whose message did not change keeps its identity.
      const changed = new Set([m.message_id, 'msg_zzz_new']);
      for (const row of rows) {
        const was = previous.find((r) => r.info.id === row.info.id);
        if (was && !changed.has(row.info.id) && i !== 30) expect(row).toBe(was);
      }
      previous = rows;
    }
  });
});

// F-011: Back then Forward while an answer streams showed only its tail. The remounted session
// joins the stream without `schema=v2` until its pages load, so kortixd sends v1 transcript frames
// for that window. The v1 store never held the streaming reply on v2, so a `message.part.delta`
// for it creates an empty stub part and appends only what streams after the remount. The v2
// thread merges the v1 rows the log lacks, and drew that fragment as the whole answer.
describe('session log: a v1 fragment never stands in for a reply the log lacks (F-011)', () => {
  const USER = 'msg_f011_user';
  const REPLY = 'msg_f011_reply';
  const PART = 'prt_f011_text';
  const prompt = { id: USER, sessionID: ROOT, role: 'user', time: { created: 9_000_000_000_000 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } } as Message;
  const v1Delta = (delta: string, id: string) =>
    ev('message.part.delta', { sessionID: ROOT, messageID: REPLY, partID: PART, field: 'text', delta }, id);
  const nativePage = () => {
    const p = page();
    for (const t of p.threads) delete t.ext;
    return p;
  };
  const replyText = (rows: { info: { id: string }; parts: Part[] }[]) =>
    rows
      .find((r) => r.info.id === REPLY)
      ?.parts.map((p) => (p as { text?: string }).text ?? '')
      .join('');

  test('on v2, the reply built from deltas that began mid-answer is not drawn', () => {
    store().applySessionLogPage(SESSION, nativePage());
    store().hydrate(ROOT, [{ info: prompt, parts: [] }]);
    // The answer started before this mount: the first delta this tab sees is mid-sentence.
    store().applyEvent(v1Delta('in that batch. 42. What the file did not say', 'evt_f011_1'));
    store().applyEvent(v1Delta(' — the Board had office record.', 'evt_f011_2'));
    const rows = selectSessionRows(store(), ROOT);
    expect(rows.some((r) => r.info.id === USER)).toBe(true);
    expect(replyText(rows)).toBeUndefined();
    const thread = sessionLogThreadWithV1Rows(store().sessionLogs[SESSION]!, selectSessionLogThread(store().sessionLogs[SESSION]!, ROOT)!, rows);
    expect(thread.messages.some((m) => m.message_id === REPLY)).toBe(false);
  });

  test('on v2, a reply the store built from an orphan delta stays out whole, tool parts included', () => {
    store().applySessionLogPage(SESSION, nativePage());
    store().hydrate(ROOT, [{ info: prompt, parts: [] }]);
    store().applyEvent(v1Delta('in that batch.', 'evt_f011_5'));
    // A tool part of the same reply arrives whole in the window: it is not a fragment, but the
    // reply's earlier text and tools are still missing from this row.
    store().applyEvent(
      ev('message.part.updated', { part: { id: 'prt_f011_tool', sessionID: ROOT, messageID: REPLY, type: 'tool', callID: 'c1', tool: 'bash', state: { status: 'running', input: { command: 'ls' }, time: { start: 1 } } } }),
    );
    expect(selectSessionRows(store(), ROOT).some((r) => r.info.id === REPLY)).toBe(false);
  });

  test('on v2, the stream put of the reply then its deltas draw the whole answer', () => {
    store().applySessionLogPage(SESSION, nativePage());
    const head = log.threads[0]!.messages[log.threads[0]!.messages.length - 1]!;
    const put = { ...structuredClone(head), message_id: REPLY, seq: head.seq + 1, role: 'assistant' as const, status: 'streaming', blocks: [{ type: 'text' as const, id: PART, text: 'Section 1. The head.' }] };
    // The join snapshot reuses the head seq: the store keys a put by its rev, never by seq.
    store().applySessionLogEvent(SESSION, ev('log.message', { rev: 10, message: put }, 'ep:5') as never);
    store().applySessionLogEvent(SESSION, ev('log.block.delta', { thread_id: ROOT, message_id: REPLY, block_id: PART, delta: ' Then the tail.' }, 'ep:6') as never);
    expect(textOf(REPLY, PART)).toBe('Section 1. The head. Then the tail.');
  });

  test('on v2, a part whose first snapshot follows its first delta is drawn once the snapshot lands', () => {
    store().applySessionLogPage(SESSION, nativePage());
    store().hydrate(ROOT, [{ info: prompt, parts: [] }]);
    store().applyEvent(ev('message.updated', { info: { id: REPLY, sessionID: ROOT, role: 'assistant', parentID: USER, time: { created: 9_000_000_000_001 } } }));
    store().applyEvent(v1Delta('Hello', 'evt_f011_3'));
    store().applyEvent(
      ev('message.part.updated', { part: { id: PART, sessionID: ROOT, messageID: REPLY, type: 'text', text: 'Hello' } }),
    );
    expect(replyText(selectSessionRows(store(), ROOT))).toBe('Hello');
  });

  test('without a session log (v1), the delta-built reply still streams', () => {
    store().hydrate(ROOT, [{ info: prompt, parts: [] }]);
    store().applyEvent(v1Delta('in that batch.', 'evt_f011_4'));
    expect(replyText(selectSessionRows(store(), ROOT))).toBe('in that batch.');
  });
});
