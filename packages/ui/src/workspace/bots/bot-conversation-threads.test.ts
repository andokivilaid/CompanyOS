import type { BotChatDraft, BotChatWorker, BotMessage, BotRun, BotRunStep } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { conversationRows, runPartCorners, type ConversationItem } from './bot-conversation-items';
import { anyThreadWaits, chatTimeline, liveSessions, PENDING_WORK_MS, START_GRACE_MS, WORK_LINE_AFTER_MS, threadedItems, withSending } from './bot-conversation-threads';

const T0 = Date.parse('2026-12-14T10:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function msg(id: string, seq: number, author: BotMessage['author'], extra: Partial<BotMessage> = {}): BotMessage {
  return {
    message_id: id,
    chat_id: 'chat-1',
    seq,
    author,
    user_id: author === 'person' ? 'user-1' : null,
    session_id: author === 'agent' ? 'worker-1' : null,
    run_id: null,
    task_id: null,
    thread_root_id: null,
    text: `${id} text`,
    files: [],
    source: author === 'person' ? 'person' : 'cli',
    created_at: at(seq),
    ...extra,
  };
}

const worker = (root: string, status: BotChatWorker['status'], session = `w-${root}`): BotChatWorker => ({
  run_id: `run-${root}`,
  session_id: session,
  thread_root_id: root,
  status,
  created_at: at(0),
});

describe('threadedItems', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const url = `/workspaces/22222222-2222-4222-8222-222222222222/artifacts/${ID}`;
  const post = { artifacts: [{ artifact_id: ID, url }] } as unknown as Partial<BotMessage>;
  const shown = (items: ConversationItem[]) => items.map((item) => ((item.kind === 'bot' && item.artifacts) || []).length);

  test('a closing reply that links to the document just posted draws no second card', () => {
    const link = { thread_root_id: 'a', text: `Done: [the plan](${url})` };
    expect(shown(threadedItems([msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a', ...post }), msg('a2', 3, 'agent', link)]))).toEqual([0, 1, 0]);
    const share = { thread_root_id: 'a', text: `Share it: https://kortix.com/share/artifact/${ID}` };
    expect(shown(threadedItems([msg('a1', 2, 'agent', { thread_root_id: 'a', ...post }), msg('a2', 3, 'agent', share)]))).toEqual([1, 0]);
    // A new ask, another thread, or a document handed over again shows it again.
    expect(
      shown(
        threadedItems([
          msg('a1', 2, 'agent', { thread_root_id: 'a', ...post }),
          msg('b1', 3, 'agent', { ...link, thread_root_id: 'b' }),
          msg('a2', 4, 'agent', { thread_root_id: 'a', ...post }),
          msg('a3', 5, 'person', { thread_root_id: 'a' }),
          msg('a4', 6, 'agent', link),
        ]),
      ),
    ).toEqual([1, 1, 1, 0, 1]);
  });
});

describe('chatTimeline', () => {
  const later = T0 + PENDING_WORK_MS + 60_000;
  const kinds = (items: ConversationItem[]) => items.map((item) => `${item.kind}:${item.key}`);
  const answers = (items: ConversationItem[], key: string) => {
    const item = items.find((i) => i.key === `dm:${key}`);
    return item?.kind === 'bot' || item?.kind === 'person' ? (item.answers ?? null) : null;
  };

  test('every message and every post shows, in the order they landed, whatever its thread', () => {
    const messages = [
      msg('a', 1, 'person'),
      msg('b', 2, 'person'),
      msg('b1', 3, 'agent', { thread_root_id: 'b' }),
      msg('a1', 4, 'agent', { thread_root_id: 'a', session_id: 'w-a' }),
      msg('a2', 5, 'agent', { thread_root_id: 'a' }),
      msg('p', 6, 'agent', { session_id: 'sess-9' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(kinds(items)).toEqual(['person:dm:a', 'person:dm:b', 'bot:dm:b1', 'bot:dm:a1', 'bot:dm:a2', 'bot:dm:p']);
    expect(items[3]).toMatchObject({ workSessionId: 'w-a' });
    expect(items[5]).toMatchObject({ workSessionId: 'sess-9' });
  });

  test('an answer names its question when another question, or the answer to one, stands between them, and only once', () => {
    const messages = [
      msg('a', 1, 'person', { text: 'Build a **website**\nfor Acme Labs' }),
      msg('b', 2, 'person', { text: 'What day is it?' }),
      msg('b1', 3, 'agent', { thread_root_id: 'b' }),
      msg('a1', 4, 'agent', { thread_root_id: 'a' }),
      msg('c', 5, 'person'),
      // The same work speaks again after a newer question: its first post already said what it is.
      msg('a2', 6, 'agent', { thread_root_id: 'a' }),
      msg('c1', 7, 'agent', { thread_root_id: 'c' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(answers(items, 'b1')).toBeNull();
    expect(answers(items, 'a1')).toEqual({ rootId: 'a', messageId: 'a', text: 'Build a website for Acme Labs' });
    expect(answers(items, 'a2')).toBeNull();
    // Right under an answer to something else: without its name it would read as more of that one.
    expect(answers(items, 'c1')).toEqual({ rootId: 'c', messageId: 'c', text: 'c text' });
  });

  test('a person reply in a thread names the message it follows, unless that thread is right above', () => {
    const messages = [
      msg('a', 1, 'person'),
      msg('a1', 2, 'agent', { thread_root_id: 'a', text: 'Draft ready' }),
      msg('near', 3, 'person', { thread_root_id: 'a' }),
      msg('b', 4, 'person'),
      msg('far', 5, 'person', { thread_root_id: 'a' }),
      msg('a2', 6, 'agent', { thread_root_id: 'a' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(answers(items, 'near')).toBeNull();
    expect(answers(items, 'b')).toBeNull();
    expect(answers(items, 'far')).toEqual({ rootId: 'a', messageId: 'near', text: 'near text' });
    expect(answers(items, 'a2')).toBeNull();
  });

  test('dots until the first answer; a worker that goes on then names its ask, and a new ask brings the dots back', () => {
    const messages = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' })];
    const items = chatTimeline({ messages, workers: [worker('a', 'running', 's-a')], now: later });
    expect(items.at(-1)).toEqual({ kind: 'working', key: 'working', at: at(2), rootId: 'a', sessionId: 's-a', about: 'a text', answered: true, workSessionId: 's-a', since: at(1) });
    const running = [worker('a', 'running', 's-a')];
    // Most turns end right after the post: no line flashes under it.
    expect(kinds(chatTimeline({ messages, workers: running, now: T0 + 2_000 + WORK_LINE_AFTER_MS - 1 }))).toEqual(['person:dm:a', 'bot:dm:a1']);
    // Not answered yet, or asked again: the dots, with no ask named.
    expect(chatTimeline({ messages: messages.slice(0, 1), workers: running, now: later }).at(-1)).not.toHaveProperty('answered');
    expect(chatTimeline({ messages: [...messages, msg('f', 3, 'person', { thread_root_id: 'a' })], workers: running, now: later }).at(-1)).not.toHaveProperty('answered');
    // A decision on an ask: the person waits for its next words, before the worker runs and while it does, until it writes.
    const decided = { rootId: 'a', seq: 2 };
    expect(chatTimeline({ messages, workers: running, decided, now: later }).at(-1)).toMatchObject({ kind: 'working', rootId: 'a', sessionId: 's-a' });
    expect(chatTimeline({ messages, workers: running, decided, now: later }).at(-1)).not.toHaveProperty('answered');
    expect(chatTimeline({ messages, workers: [worker('a', 'done')], waitingRoots: ['a'], decided, now: later }).at(-1)).toMatchObject({ kind: 'working', rootId: 'a' });
    expect(kinds(chatTimeline({ messages, workers: [worker('a', 'done')], decided, now: later }))).toEqual(['person:dm:a', 'bot:dm:a1']);
    const wrote = [...messages, msg('a2', 3, 'agent', { thread_root_id: 'a' })];
    expect(kinds(chatTimeline({ messages: wrote, workers: running, waitingRoots: ['a'], decided, now: T0 + 3_000 }))).toEqual(['person:dm:a', 'bot:dm:a1', 'bot:dm:a2']);
    // A session the Agent started says more than the thread that started it.
    const background = [{ run_id: 'r', session_id: 's-r', title: 'Launch page', created_at: at(2) }];
    expect(chatTimeline({ messages, workers: running, background, now: later }).at(-1)).toMatchObject({ about: 'Launch page', workSessionId: 's-r' });
    expect(kinds(chatTimeline({ messages, workers: [worker('a', 'done')], now: later }))).toEqual(['person:dm:a', 'bot:dm:a1']);
  });

  test('a message with no answer yet works for PENDING_WORK_MS, a follow-up too, before its worker is listed', () => {
    expect(PENDING_WORK_MS).toBe(120_000);
    const messages = [msg('a', 1, 'person')];
    expect(chatTimeline({ messages, now: T0 + 2_000 })[1]).toMatchObject({ kind: 'working', sessionId: null });
    expect(chatTimeline({ messages, now: T0 + 1_000 + PENDING_WORK_MS + 1 })).toHaveLength(1);
    const followUp = [...messages, msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('f', 30, 'person', { thread_root_id: 'a' })];
    expect(kinds(chatTimeline({ messages: followUp, now: T0 + 40_000 })).at(-1)).toBe('working:working');
    expect(anyThreadWaits(followUp, T0 + 40_000)).toBe(true);
    expect(anyThreadWaits(followUp.slice(0, 2), T0 + 3_000)).toBe(false);
  });

  test('a run this reader stopped says so at once; a run that ended by itself keeps its moment for the answer', () => {
    const messages = [msg('a', 1, 'person')];
    const done = { ...worker('a', 'done'), finished_at: at(10) };
    const now = T0 + 10_500;
    expect(chatTimeline({ messages, workers: [done], now }).at(-1)).toMatchObject({ kind: 'working' });
    const pressed = new Map([[done.session_id, T0 + 9_500]]);
    expect(chatTimeline({ messages, workers: [done], now, pressed }).at(-1)).toMatchObject({ kind: 'notice', stopped: true });
    expect(anyThreadWaits(messages, now, [done], pressed)).toBe(false);
    // An old press says nothing about a later run of the same session.
    const old = new Map([[done.session_id, T0 - 60_000]]);
    expect(chatTimeline({ messages, workers: [done], now, pressed: old }).at(-1)).toMatchObject({ kind: 'working' });
  });

  test('a run that ended with no answer (Stop) waits for nothing and says so; an answer or a new ask clears it', () => {
    const messages = [msg('a', 1, 'person')];
    const workers = [{ ...worker('a', 'done'), finished_at: at(10) }];
    expect(chatTimeline({ messages, workers, now: T0 + 11_000 }).at(-1)).toMatchObject({ kind: 'working' });
    expect(chatTimeline({ messages, workers, now: T0 + 14_000 }).at(-1)).toMatchObject({ kind: 'notice', stopped: true });
    expect(anyThreadWaits(messages, T0 + 14_000, workers)).toBe(false);
    const answered = [...messages, msg('r', 9, 'agent', { thread_root_id: 'a' })];
    expect(kinds(chatTimeline({ messages: answered, workers, now: T0 + 14_000 })).at(-1)).toBe('bot:dm:r');
    const again = [...messages, msg('b', 12, 'person', { thread_root_id: 'a' })];
    expect(chatTimeline({ messages: again, workers, now: T0 + 14_000 }).at(-1)).toMatchObject({ kind: 'working' });
  });

  test('many things at work are one working row, never a list: the running thread written to last, then one that waits, then a session', () => {
    const messages = [msg('a', 1, 'person'), msg('b', 2, 'person'), msg('c', 3, 'person')];
    const row = (input: Partial<Parameters<typeof chatTimeline>[0]>) => {
      const items = chatTimeline({ messages, now: later, ...input }).filter((item) => item.kind === 'working');
      expect(items.length).toBeLessThanOrEqual(1);
      return items[0];
    };
    expect(row({ now: T0 + 4_000 })).toEqual({ kind: 'working', key: 'working', at: at(3), rootId: 'c', sessionId: null, starting: true, since: at(3) });
    // Its computer still boots: the row says that, and drops it once a model works.
    expect(row({ now: T0 + 4_000, workers: [{ ...worker('c', 'running', 's-c'), starting: true }] })).toMatchObject({ sessionId: 's-c', starting: true });
    expect(row({ now: T0 + 4_000, workers: [worker('c', 'running', 's-c')] })).not.toHaveProperty('starting');
    // A running worker says what it does, so it wins over a message that still waits for one.
    expect(row({ now: T0 + 4_000, workers: [worker('a', 'running', 's-a'), worker('b', 'running', 's-b')] })).toMatchObject({ rootId: 'b', sessionId: 's-b' });
    const followUp = [...messages, msg('f', 9, 'person', { thread_root_id: 'a' })];
    expect(row({ messages: followUp, workers: [worker('b', 'running', 's-b'), worker('a', 'running', 's-a')] })).toMatchObject({ rootId: 'a', sessionId: 's-a' });
    const run = (id: string, title: string, steps?: BotRun['steps']) => ({ run_id: id, session_id: `s-${id}`, title, created_at: at(4), ...(steps ? { steps } : {}) });
    expect(row({ background: [run('new', 'Build the launch page. It has three sections.')] })).toEqual({ kind: 'working', key: 'working', at: at(3), rootId: null, sessionId: null, about: 'Build the launch page', workSessionId: 's-new', since: at(4) });
    // Two running threads, a session of the Agent and three threads in line: still the one row of the thread written to last, with that session on it.
    expect(row({ workers: [worker('b', 'running', 's-b'), worker('a', 'running', 's-a')], background: [run('new', 'Draft the post')], waitingRoots: ['c'] })).toEqual({
      kind: 'working',
      key: 'working',
      at: at(3),
      rootId: 'b',
      sessionId: 's-b',
      since: at(2),
      others: [{ runId: 'new', title: 'Draft the post', sessionId: 's-new', since: at(4), steps: [] }],
    });
    expect(row({ background: [run('newer', 'Draft the post'), run('older', 'Plan the launch')] })).toMatchObject({ rootId: null, about: 'Draft the post', others: [{ runId: 'older', title: 'Plan the launch' }] });
    expect(row({})).toBeUndefined();
  });

  test("a session of the Agent with a plan carries its steps, and a thread's row its own worker's", () => {
    const steps: BotRunStep[] = [
      { title: 'Read the brief', status: 'completed' },
      { title: 'Draft the copy', status: 'in_progress' },
      { title: 'Build the page', status: 'pending' },
    ];
    const background = [{ run_id: 'r1', session_id: 's-1', title: 'Launch page for Northwind Pottery', created_at: at(4), steps }];
    const messages = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' })];
    expect(chatTimeline({ messages, background, now: later }).at(-1)).toEqual({
      kind: 'working',
      key: 'working',
      at: at(2),
      rootId: null,
      sessionId: null,
      about: 'Launch page for Northwind Pottery',
      workSessionId: 's-1',
      since: at(4),
      steps,
    });
    // No plan yet: the line alone.
    expect(chatTimeline({ messages, background: [{ ...background[0]!, steps: [] }], now: later }).at(-1)).not.toHaveProperty('steps');
    // A thread that waits for its first answer is the row, with the plan of its own worker, never the session's.
    expect(chatTimeline({ messages: messages.slice(0, 1), background, workers: [{ ...worker('a', 'running', 's-a'), steps: steps.slice(0, 2) }], now: later }).at(-1)).toMatchObject({ rootId: 'a', steps: steps.slice(0, 2) });
    expect(chatTimeline({ messages: messages.slice(0, 1), background, workers: [worker('a', 'running', 's-a')], now: later }).at(-1)).not.toHaveProperty('steps');
  });

  test('a thread with no worker START_GRACE_MS after its last ask says its start is slow; a worker that ran before never does', () => {
    expect(START_GRACE_MS).toBe(15_000);
    const messages = [msg('a', 1, 'person')];
    const last = (input: Partial<Parameters<typeof chatTimeline>[0]>) => chatTimeline({ messages, now: T0, ...input }).at(-1);
    // The server's line, past PENDING_WORK_MS too.
    expect(last({ waitingRoots: ['a'], now: T0 + 3_000 })).not.toHaveProperty('slowStart');
    expect(last({ waitingRoots: ['a'], now: T0 + PENDING_WORK_MS * 10 })).toMatchObject({ kind: 'working', rootId: 'a', slowStart: true });
    // A message the server has not listed yet: the same, from its own time.
    expect(last({ now: T0 + 1_000 + START_GRACE_MS })).not.toHaveProperty('slowStart');
    expect(last({ now: T0 + 1_001 + START_GRACE_MS })).toMatchObject({ rootId: 'a', slowStart: true });
    // A plain message that continued a thread whose worker finished: that worker takes it, so the line stays neutral.
    const continued = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' }), msg('b', 3, 'person', { thread_root_id: 'a' })];
    expect(chatTimeline({ messages: continued, workers: [worker('a', 'done')], now: T0 + 60_000 }).at(-1)).toEqual({ kind: 'working', key: 'working', at: at(3), rootId: 'a', sessionId: null, starting: true, since: at(3) });
    // Measured from the newest ask of the thread, not from its root.
    expect(chatTimeline({ messages: [...messages, msg('f', 20, 'person', { thread_root_id: 'a' })], now: T0 + 30_000 }).at(-1)).not.toHaveProperty('slowStart');
  });

  test("a thread's notice is its failure row while it is the last word, and goes once the Agent works or answers", () => {
    const messages = [msg('a', 1, 'person'), msg('n', 2, 'agent', { source: 'notice', thread_root_id: 'a', text: 'Could not start' })];
    expect(chatTimeline({ messages, now: later })[1]).toEqual({ kind: 'notice', key: 'dm:n', at: at(2), text: 'Could not start', failure: true });
    expect(kinds(chatTimeline({ messages: [...messages, msg('r', 3, 'agent', { thread_root_id: 'a' })], now: later }))).toEqual(['person:dm:a', 'bot:dm:r']);
    expect(kinds(chatTimeline({ messages, workers: [worker('a', 'running')], now: later }))).toEqual(['person:dm:a', 'working:working']);
  });

  test('a top-level notice is a quiet centred row', () => {
    const items = chatTimeline({ messages: [msg('n', 1, 'agent', { source: 'notice', text: 'Agent restarted' })], now: later });
    expect(items).toEqual([{ kind: 'notice', key: 'dm:n', at: at(1), text: 'Agent restarted' }]);
  });

  test('a reply whose root is on an older page still shows; its running thread has no ask to name, so no line', () => {
    const items = chatTimeline({ messages: [msg('r', 5, 'agent', { thread_root_id: 'old' })], workers: [worker('old', 'running', 's')], now: later });
    expect(kinds(items)).toEqual(['bot:dm:r']);
  });

  test('a quick second message filed in the same thread, then two posts: four plain rows, no line says what anything answers', () => {
    const messages = [
      msg('a', 1, 'person', { text: 'Hi' }),
      msg('b', 2, 'person', { thread_root_id: 'a', text: 'Can you check the Acme Labs invoice?' }),
      msg('a1', 3, 'agent', { thread_root_id: 'a', text: 'Hi Alex.' }),
      msg('a2', 4, 'agent', { thread_root_id: 'a', text: 'The invoice is paid.' }),
    ];
    const items = chatTimeline({ messages, now: later });
    expect(kinds(items)).toEqual(['person:dm:a', 'person:dm:b', 'bot:dm:a1', 'bot:dm:a2']);
    expect(items.map((item) => (item.kind === 'person' || item.kind === 'bot' ? (item.answers ?? null) : 'other'))).toEqual([null, null, null, null]);
    const groups = conversationRows(items).filter((row) => row.type === 'group');
    expect(groups.map((row) => (row.type === 'group' ? row.items.map((item) => item.kind) : null))).toEqual([['person', 'person'], ['bot', 'bot']]);
  });

  test('a person message that continues the thread right above it names nothing', () => {
    const messages = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' }), msg('b', 3, 'person', { thread_root_id: 'a' }), msg('a2', 4, 'agent', { thread_root_id: 'a' })];
    const items = chatTimeline({ messages, now: later });
    expect(answers(items, 'b')).toBeNull();
    expect(answers(items, 'a2')).toBeNull();
  });

  test('a plain message draws the same rows before and after the server files it in the last thread', () => {
    const base = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' })];
    const rows = (thread: string | null) => {
      const items = chatTimeline({ messages: [...base, msg('b', 3, 'person', { thread_root_id: thread })], workers: [worker('a', 'running', 's-a')], now: T0 + 4_000 });
      return items.map((item) => [item.key, item.kind === 'person' || item.kind === 'bot' ? (item.answers ?? null) : null]);
    };
    // Sent (no thread yet), then stored (in thread a): the same keys, once each, and no new line.
    expect(rows('a')).toEqual(rows(null));
    expect(rows('a')).toEqual([
      ['dm:a', null],
      ['dm:a1', null],
      ['dm:b', null],
      ['working', null],
    ]);
  });

  test('two posts and the working row are one run of the Agent', () => {
    const messages = [msg('a', 1, 'person'), msg('r', 2, 'agent', { thread_root_id: 'a' }), msg('r2', 3, 'agent', { thread_root_id: 'a' })];
    const groups = conversationRows(chatTimeline({ messages, workers: [worker('a', 'running')], now: later })).filter((row) => row.type === 'group');
    expect(groups.map((row) => (row.type === 'group' ? row.items.map((item) => item.kind) : null))).toEqual([['person'], ['bot', 'bot', 'working']]);
  });
});

describe('a send and its answer', () => {
  test('a send stays while a read answers without it, and the stored row replaces it', () => {
    const sent = msg('new', 0, 'person');
    const before = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' })];
    expect(withSending(before, [sent]).map((m) => [m.message_id, m.seq])).toEqual([['a', 1], ['a1', 2], ['new', 3]]);
    const stored = [...before, msg('new', 3, 'person', { thread_root_id: 'a' })];
    expect(withSending(stored, [sent])).toBe(stored);
  });

  test("the server's waiting line, one read old, brings no dots back under an answer or a notice", () => {
    const answered = [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' })];
    expect(chatTimeline({ messages: answered, waitingRoots: ['a'], now: T0 + 3_000 }).map((item) => item.kind)).toEqual(['person', 'bot']);
    const failed = [msg('a', 1, 'person'), msg('n', 2, 'agent', { source: 'notice', thread_root_id: 'a' })];
    expect(chatTimeline({ messages: failed, waitingRoots: ['a'], now: T0 + 3_000 }).map((item) => item.kind)).toEqual(['person', 'notice']);
  });
});

describe('runPartCorners', () => {
  const post = (key: string, extra: Partial<Extract<ConversationItem, { kind: 'bot' }>> = {}): ConversationItem => ({ kind: 'bot', key, text: key, at: at(1), streaming: false, post: 'stored', ...extra });

  test('text bubbles and the cards under them join as one stack, on the speaker side only', () => {
    const files = [{ path: '/a/deck.pdf', kind: 'file' }, { path: '/a/deck.pptx', kind: 'file' }, { path: '/a/deck.pdf', kind: 'file' }];
    expect(runPartCorners([post('one'), post('two', { files })], 'start')).toEqual([
      ['rounded-2xl rounded-bl-md'],
      // Its bubble, then its files: cards side by side are one part of the stack.
      ['rounded-2xl rounded-l-md', 'rounded-2xl rounded-tl-md'],
    ]);
    expect(runPartCorners([post('one')], 'start')).toEqual([['rounded-2xl']]);
  });

  test('a line above or below a bubble ends the stack: what it answers, a failed send, the working row', () => {
    const named = post('two', { answers: { rootId: 'a', messageId: 'a', text: 'a text' } });
    const working: ConversationItem = { kind: 'working', key: 'w', at: at(1), rootId: 'a', sessionId: null };
    expect(runPartCorners([post('one'), named, working], 'start')).toEqual([['rounded-2xl'], ['rounded-2xl'], []]);
    const person = (key: string, unsent?: null): ConversationItem => ({ kind: 'person', key, text: key, at: at(1), sender: null, ...(unsent === null ? { unsent } : {}) });
    expect(runPartCorners([person('a'), person('b', null), person('c')], 'end')).toEqual([['rounded-2xl rounded-br-md'], ['rounded-2xl rounded-tr-md'], ['rounded-2xl']]);
  });
});

describe('a post while it is written', () => {
  const draft = (text: string, extra: Partial<BotChatDraft> = {}): BotChatDraft => ({ draftId: 'call-1', sessionId: 'w-a', state: 'writing', text, startedAt: at(20), before: [], ...extra });
  const base = { messages: [msg('a', 1, 'person')], workers: [worker('a', 'running')], now: T0 + 30_000 };
  const post = msg('a1', 2, 'agent', { thread_root_id: 'a', session_id: 'w-a', text: 'Hello there', created_at: at(21) });

  test('it stands in place of the working line, and its message keeps the row', () => {
    const writing = chatTimeline({ ...base, drafts: [draft('Hello')] });
    expect(writing.map((item) => [item.kind, item.key])).toEqual([['person', 'dm:a'], ['bot', 'live:call-1']]);
    expect(writing[1]).toMatchObject({ text: 'Hello', streaming: true, workSessionId: 'w-a' });

    const stored = chatTimeline({ ...base, messages: [...base.messages, post], now: T0 + 22_000, adopted: new Map([['a1', 'call-1']]) });
    expect(stored.map((item) => [item.kind, item.key])).toEqual([['person', 'dm:a'], ['bot', 'live:call-1']]);
    expect(stored[1]).toMatchObject({ text: 'Hello there', streaming: false, messageId: 'a1' });
  });

  test('a link that may be half written draws no card, and a long draft gets no second working line', () => {
    const url = '/workspaces/22222222-2222-4222-8222-222222222222/artifacts/11111111-1111-4111-8111-111111111111';
    const items = chatTimeline({ ...base, now: T0 + 60_000, drafts: [draft(`The plan: [open](${url})`)] });
    expect(items.map((item) => item.kind)).toEqual(['person', 'bot']);
    expect(items[1]).toMatchObject({ artifacts: undefined });
  });

  test('without drafts the timeline is what it was', () => {
    expect(chatTimeline({ ...base, drafts: [], adopted: new Map() })).toEqual(chatTimeline(base));
  });
});

test('liveSessions: the newest while a message waits, then the running ones, at most two', () => {
  const since = (root: string, status: BotChatWorker['status'], seconds: number) => ({ ...worker(root, status), created_at: at(seconds) });
  // The server lists the running ones first.
  const workers = [since('a', 'running', 1), since('b', 'running', 2), since('c', 'done', 3)];
  expect(liveSessions(workers, false)).toEqual(['w-b', 'w-a']);
  expect(liveSessions(workers, true)).toEqual(['w-c', 'w-b']);
  expect(liveSessions([...workers, since('d', 'running', 4)], true)).toEqual(['w-d', 'w-b']);
  expect(liveSessions([since('a', 'done', 1)], false)).toEqual([]);
});

test('what the Agent says about its suggestions stays out of the chat; an answer to the person does not', () => {
  const suggestions = { kind: 'suggestions' as const, id: null, label: null };
  const items = chatTimeline({ messages: [msg('a', 1, 'person'), msg('a1', 2, 'agent', { thread_root_id: 'a' }), msg('s', 3, 'agent', { origin: suggestions })], now: T0 + 60_000 });
  expect(items.map((item) => ('text' in item ? item.text : item.kind))).toEqual(['a text', 'a1 text']);
});
