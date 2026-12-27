/**
 * The pure half of the agent chat's thread router: what leaves in a request,
 * how an answer is read, and the decision. The decision moves a person's
 * message between threads, so every boundary is pinned here.
 */
import { describe, expect, test } from 'bun:test';
import {
  ROUTER_QUOTE_CHARS,
  ROUTER_TEXT_CHARS,
  THREAD_ROUTER_SUBPROCESSOR,
  routerDecision,
  routerJudgment,
  routerRequest,
  routerSubjectKey,
  routerSubjectRequest,
  routerSubjects,
  threadRouterNoticeServed,
  type RouterThread,
} from './thread-router';

const thread = (root: string, topic: string, over: Partial<RouterThread> = {}): RouterThread => ({
  root,
  topic,
  status: 'done',
  idleMs: 3 * 60_000,
  latest: [`Person: ${topic}`, 'Agent: Done.'],
  ...over,
});
const DECK = thread('11111111-1111-4111-8111-111111111111', 'Make a deck about the Q1 plan');
const INVOICE = thread('22222222-2222-4222-8222-222222222222', 'Fix the invoice export test', { status: 'working' });

describe('the request', () => {
  test('names threads by letter and carries no id', () => {
    const body = routerRequest('jev-test', { text: 'make the title bigger', fileNames: [], threads: [DECK, INVOICE] }) as any;
    expect(body.model).toBe('jev-test');
    expect(Object.keys(body.state.threads)).toEqual(['A', 'B']);
    expect(body.state.threads.B).toEqual({
      topic: 'Fix the invoice export test',
      status: 'the agent is working on it now',
      last_active: '3 minutes ago',
      latest_messages: INVOICE.latest,
    });
    expect(Object.keys(body.questions)).toEqual(['continues', 'light', 'thread', 'fits_A', 'fits_B']);
    expect(body.questions.fits_B.instructions).toContain('`threads.B`');
    expect(Object.keys(body.questions.thread.criteria)).toEqual(['A', 'B']);
    const sent = JSON.stringify(body);
    expect(sent.includes(DECK.root) || sent.includes(INVOICE.root)).toBe(false);
  });

  test('one thread needs no choice; long text is clipped; a message of files only still has words', () => {
    const long = 'x'.repeat(ROUTER_TEXT_CHARS + 500);
    const one = routerRequest('m', { text: long, fileNames: ['plan.pdf'], threads: [thread('r', 't', { latest: [`Agent: ${long}`] })] }) as any;
    expect(Object.keys(one.questions)).toEqual(['continues', 'light', 'fits_A']);
    expect(one.state.message.length).toBe(ROUTER_TEXT_CHARS + 1);
    expect(one.state.threads.A.latest_messages[0].length).toBe(ROUTER_QUOTE_CHARS + 1);
    expect(one.state.attached_files).toEqual(['plan.pdf']);
    const bare = routerRequest('m', { text: '  ', fileNames: [], threads: [DECK] }) as any;
    expect(bare.state.message).toBe('(no text)');
    expect('attached_files' in bare.state).toBe(false);
  });
});

const noul = (value: unknown) => ({ type: 'noul', noul: value });
const pick = (choice: unknown, p: unknown) => ({ type: 'choice', choice, confidence: 0.9, probabilities: { [String(choice)]: p } });

describe('reading the answer', () => {
  test('a full answer names the picked thread by its root', () => {
    const body = { answers: { continues: noul(0.9), light: noul(0.2), thread: pick('B', 0.8), fits_A: noul(0.1), fits_B: noul(0.7) } };
    expect(routerJudgment(body, [DECK, INVOICE])).toEqual({
      continues: 0.9,
      light: 0.2,
      pick: { root: INVOICE.root, p: 0.8 },
      // Every thread, newest first, with whether its agent is at work.
      about: [
        { root: DECK.root, p: 0.1 },
        { root: INVOICE.root, p: 0.7 },
      ],
    });
  });

  test('with one thread the pick is that thread', () => {
    expect(routerJudgment({ answers: { continues: noul(0.9), light: noul(0.2) } }, [DECK])).toEqual({ continues: 0.9, light: 0.2, pick: { root: DECK.root, p: 1 }, about: [{ root: DECK.root, p: 0 }] });
  });

  test('a subject answer that is missing or out of range counts as 0, and the judgment holds', () => {
    for (const fits of [undefined, noul(3), noul('0.9')]) {
      const body = { answers: { continues: noul(0.9), light: noul(0.2), thread: pick('A', 0.5), ...(fits ? { fits_A: fits } : {}) } };
      expect(routerJudgment(body, [DECK, INVOICE])?.about[0]).toEqual({ root: DECK.root, p: 0 });
    }
  });

  test.each([
    ['no body', null],
    ['a string', 'ok'],
    ['no answers', { model: 'm' }],
    ['a missing judgment', { answers: { continues: noul(0.9), thread: pick('A', 0.9) } }],
    ['a probability above 1', { answers: { continues: noul(1.2), light: noul(0.2), thread: pick('A', 0.9) } }],
    ['a probability that is no number', { answers: { continues: noul('0.9'), light: noul(0.2), thread: pick('A', 0.9) } }],
    ['NaN', { answers: { continues: noul(Number.NaN), light: noul(0.2), thread: pick('A', 0.9) } }],
    ['no choice among several threads', { answers: { continues: noul(0.9), light: noul(0.2) } }],
    ['a thread that was not sent', { answers: { continues: noul(0.9), light: noul(0.2), thread: pick('C', 0.9) } }],
    ['a choice that is an id', { answers: { continues: noul(0.9), light: noul(0.2), thread: pick(DECK.root, 0.9) } }],
    ['a choice without its probability', { answers: { continues: noul(0.9), light: noul(0.2), thread: { type: 'choice', choice: 'A', probabilities: {} } } }],
  ])('%s is no answer', (_name, body) => {
    expect(routerJudgment(body, [DECK, INVOICE])).toBeNull();
  });

  test('no threads, no answer', () => {
    expect(routerJudgment({ answers: { continues: noul(0.9), light: noul(0.2) } }, [])).toBeNull();
  });
});

describe('the decision', () => {
  const OTHER = '33333333-3333-4333-8333-333333333333';
  /** One thread (`DECK`), with the probability that the message is about its subject. */
  const decide = (continues: number, light: number, p = 0.9, about = 0, working = false) =>
    routerDecision({ continues, light, pick: { root: DECK.root, p }, about: [{ root: DECK.root, p: about }] });
  const JOIN = expect.objectContaining({ kind: 'thread', root: DECK.root });

  test('a thread about the message’s subject takes it, also when the message stands by itself', () => {
    // A new question about a subject the chat already has a thread on: the model says "does not continue" and "is about it".
    expect(decide(0.11, 0.01, 0.7, 0.96)).toEqual(JOIN);
    expect(decide(0.2, 0.1, 0.9, 0.99)).toEqual(JOIN);
    expect(decide(0, 0, 0.2, 0.5)).toEqual(JOIN);
    // In doubt, and for small talk about a thread: that thread, not the newest one.
    expect(decide(0.4, 0.1, 0.59, 0.99)).toEqual(JOIN);
    expect(routerDecision({ continues: 0.1, light: 0.95, pick: { root: DECK.root, p: 0.9 }, about: [{ root: DECK.root, p: 0.8 }] }, 'newest')).toEqual(JOIN);
  });

  test('of several threads about the subject, the newest of the likeliest takes it', () => {
    const about = (...ps: number[]) => ps.map((p, index) => ({ root: `t${index}`, p }));
    const subject = (list: ReturnType<typeof about>) => routerDecision({ continues: 0.1, light: 0.1, pick: { root: 't9', p: 0.3 }, about: list });
    // Newest first. Three are about it: the newest within the margin of the best wins.
    expect(subject(about(0.1, 0.85, 0.95, 0.9))).toEqual({ kind: 'thread', root: 't1', subject: true });
    // One far below the best is not the place, however new.
    expect(subject(about(0.55, 0.1, 0.95))).toEqual({ kind: 'thread', root: 't2', subject: true });
    expect(subject(about(0.49, 0.2))).toEqual({ kind: 'new' });
  });

  test('the thread about the subject takes the message whatever its agent does: one subject, one session', () => {
    // Not started, at work or idle: the decision reads no state, so a question that stands by itself joins.
    expect(decide(0.1, 0.1, 0.9, 0.95)).toEqual(JOIN);
    expect(decide(0.8, 0.1, 0.4, 0.95)).toEqual(JOIN);
    // Of two about the subject, the newer one, also when it is the busy one.
    expect(
      routerDecision({ continues: 0.1, light: 0.1, pick: { root: DECK.root, p: 0.9 }, about: [{ root: DECK.root, p: 0.95 }, { root: OTHER, p: 0.9 }] }),
    ).toEqual({ kind: 'thread', root: DECK.root, subject: true });
  });

  test('a follow-up with no subject of its own joins the clear pick', () => {
    expect(decide(0.5, 0.1, 0.6)).toEqual(JOIN);
    expect(decide(0.99, 0.99)).toEqual(JOIN);
    // The decision says which rule chose the thread: a subject join with no place becomes new work.
    expect(decide(0.99, 0.1, 0.9, 0.9)).toEqual({ kind: 'thread', root: DECK.root });
    expect(decide(0.11, 0.01, 0.7, 0.96)).toEqual({ kind: 'thread', root: DECK.root, subject: true });
    // "yes, do that" reads as about every thread: the choice between them settles which.
    const about = ['t0', DECK.root, 't2'].map((root) => ({ root, p: 0.9 }));
    expect(routerDecision({ continues: 0.99, light: 0.2, pick: { root: DECK.root, p: 0.98 }, about })).toEqual(JOIN);
  });

  test('a follow-up whose thread is unclear moves nothing', () => {
    expect(decide(0.95, 0.1, 0.59)).toEqual({ kind: 'rules' });
    expect(decide(0.95, 0.1, 0.59, 0.49)).toEqual({ kind: 'rules' });
  });

  test('new work that no thread is about starts a new thread', () => {
    expect(decide(0.3, 0.1)).toEqual({ kind: 'new' });
    expect(decide(0, 0.69)).toEqual({ kind: 'new' });
    expect(decide(0.2, 0.1, 0.9, 0.49)).toEqual({ kind: 'new' });
  });

  test('small talk that fits no thread reuses the newest thread, and starts none', () => {
    const judgment = { continues: 0.05, light: 0.7, pick: { root: DECK.root, p: 0.9 }, about: [{ root: DECK.root, p: 0 }] };
    expect(routerDecision(judgment, 'newest')).toEqual({ kind: 'light', root: 'newest' });
    expect(routerDecision({ ...judgment, light: 0.95 }, 'newest')).toEqual({ kind: 'light', root: 'newest' });
    // No thread to reuse: the time rules decide.
    expect(decide(0.05, 0.7)).toEqual({ kind: 'rules' });
  });

  test('doubt moves nothing', () => {
    for (const continues of [0.31, 0.4, 0.49]) expect(decide(continues, 0.1)).toEqual({ kind: 'rules' });
  });
});

describe('the subject call', () => {
  const scores = (...values: unknown[]) => ({ answers: Object.fromEntries(values.map((value, index) => [routerSubjectKey(index), noul(value)])) });

  test('one question a thread, each with its own thread; the state is the message alone and carries no id', () => {
    const long = 'y'.repeat(ROUTER_QUOTE_CHARS + 50);
    const stand = thread('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Plan the market stand', { latest: ['Person: one', 'Agent: two', 'Person: three', `Agent: ${long}`], idleMs: 3 * 86_400_000 });
    const body = routerSubjectRequest('jev-test', { text: 'how wide is the stand?', fileNames: ['map.pdf'], threads: [DECK, stand] }) as any;
    expect(body.model).toBe('jev-test');
    expect(body.state).toEqual({ message: 'how wide is the stand?', attached_files: ['map.pdf'] });
    expect(Object.keys(body.questions)).toEqual(['T1', 'T2']);
    expect(body.questions.T1).toMatchObject({ type: 'noul', instructions: { thread: { topic: DECK.topic, last_active: '3 minutes ago', latest_messages: DECK.latest } } });
    expect(body.questions.T2.instructions.question).toContain('`thread`');
    // The newest messages only, the agent's too, each clipped.
    const latest = body.questions.T2.instructions.thread.latest_messages;
    expect(latest.slice(0, 2)).toEqual(['Agent: two', 'Person: three']);
    expect(latest[2].length).toBe(ROUTER_QUOTE_CHARS + 1);
    expect(body.questions.T2.instructions.thread.last_active).toBe('3 days ago');
    expect(JSON.stringify(body).includes(DECK.root) || JSON.stringify(body).includes(stand.root)).toBe(false);
  });

  test('the answer is one probability a thread, in their order', () => {
    expect(routerSubjects(scores(0.1, 0.96), [DECK, INVOICE])).toEqual([0.1, 0.96]);
    expect(routerSubjects(scores(), [])).toEqual([]);
    // A thread with no usable answer is not about the message; the others keep theirs.
    expect(routerSubjects(scores(0.9), [DECK, INVOICE])).toEqual([0.9, 0]);
    expect(routerSubjects(scores(1.5, 0.8), [DECK, INVOICE])).toEqual([0, 0.8]);
    expect(routerSubjects(scores('0.1', 0.8), [DECK, INVOICE])).toEqual([0, 0.8]);
  });

  test.each([
    ['no body', null],
    ['no answers', { model: 'm' }],
  ])('%s is no answer', (_name, body) => {
    expect(routerSubjects(body, [DECK, INVOICE])).toBeNull();
  });
});

describe('the prod hold', () => {
  test('outside prod the notice is no gate', () => {
    for (const env of ['dev', 'staging', 'preview']) expect(threadRouterNoticeServed(env, '2026-12-17')).toBe(true);
  });

  test('prod never calls a vendor that has no subprocessor row', async () => {
    const { SUBPROCESSORS_CORE, SUBPROCESSORS_OPTIONAL } = await import('@kortix/shared/subprocessors');
    const listed = [...SUBPROCESSORS_CORE, ...SUBPROCESSORS_OPTIONAL].some((row) => row.name.startsWith(THREAD_ROUTER_SUBPROCESSOR));
    // The row is added by a person, with the vendor's legal name and its notice date. Until then: off.
    if (!listed) expect(threadRouterNoticeServed('prod', '2099-01-01')).toBe(false);
    else expect(threadRouterNoticeServed('prod', '2000-01-01')).toBe(false);
  });
});
