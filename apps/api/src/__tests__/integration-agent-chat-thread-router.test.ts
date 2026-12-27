/**
 * The thread router of the agent chat (`thread-router.ts`), through the real
 * route and a real database. The model is faked at `fetch`: every call to the
 * vendor's host is counted and answered by the test. Session create is faked
 * as in `integration-agent-chat-threads.test.ts`.
 *
 * What must hold whatever the model does: a plain message is stored once, in
 * one thread of its own chat, and no text leaves when the router is off.
 */
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import * as realLifecycle from '../projects/session-lifecycle';
import * as realDrain from '../projects/session-lifecycle/drain';
import * as realJobQueue from '../shared/job-queue';
import type { CreateSessionCommand, SessionLifecycleResult } from '../projects/session-lifecycle';

const createCalls: CreateSessionCommand[] = [];
const sessionByCreateKey = new Map<string, string>();

/** The worker create, faked: one session per idempotency key, its run recorded as session create records it. */
async function fakeCreateSession(command: CreateSessionCommand): Promise<SessionLifecycleResult> {
  createCalls.push(command);
  const key = command.idempotencyKey!;
  let sessionId = sessionByCreateKey.get(key);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    sessionByCreateKey.set(key, sessionId);
    await db.insert(projectSessions).values({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: sessionId,
      agentName: 'ledger',
      status: 'running',
      createdBy: command.userId,
      visibility: 'private',
      spaceId: null,
      metadata: command.metadata ?? {},
    });
    await recordAgentChatSessionRun({
      chatId: command.botChatId!,
      sessionId,
      userId: command.userId,
      title: String((command.body as { title_source?: string }).title_source ?? ''),
      threadRootId: command.agentChatThreadRootId ?? null,
    });
  }
  return { status: 'created', sessionId, row: { sessionId } as never };
}

mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));
mock.module('../projects/session-lifecycle', () => ({
  ...realLifecycle,
  createSession: fakeCreateSession,
  drainSessionLifecycleQueue: async () => undefined,
}));
mock.module('../shared/job-queue', () => ({ ...realJobQueue, runQueueNow: async () => 0 }));

const { accountMembers, accounts, jobQueue, projectMembers, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } = await import('@kortix/db');
const { agentChatMessages, agentChatRuns } = await import('@kortix/db/schema');
const { and, asc, eq, inArray, sql } = await import('drizzle-orm');
const { config } = await import('../config');
const { app } = await import('../index');
const { grantBotToPerson } = await import('../projects/lib/agent-bots/grants');
const { recordAgentChatSessionRun } = await import('../projects/lib/agent-bots/runs');
const { logger } = await import('../lib/logger');
const { postThreadNotice } = await import('../projects/lib/agent-bots/messages');
const { routerPool, routerThreads, THREAD_ROUTER_MODEL } = await import('../projects/lib/agent-bots/thread-router');
const { AGENT_CHAT_QUEUE, AGENT_CHAT_RUNNING_THREADS_MAX, routeAgentChatMessage, settleUndeliveredThreadMessage } = await import('../projects/lib/agent-bots/threads');
const { createAccountToken } = await import('../repositories/account-tokens');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
import type { LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: ledger
project:
  name: thread-router
agents:
  ledger:
    title: Ledger
    description: Keeps the books.
    primary: true
    prompt: You keep the books.
    tools: "*"
`;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const A = crypto.randomUUID();
const USERS = [OWNER, A];
const VENDOR = 'https://jev.example.test';
let key = '';
let upstream: LocalGitUpstream;
let chatId = '';

/** What the fake model answers; a thrown error is a failed call. */
type Jev = (body: any) => Promise<Response> | Response;
const jevCalls: Array<{ body: any; auth: string | null }> = [];
let jev: Jev = () => new Response('{}', { status: 500 });
/** Every log line of the router, as it is written. */
const routerLogs: string[] = [];
const realFetch = globalThis.fetch;
const realConfig = { key: config.TYPESAFE_API_KEY, url: config.TYPESAFE_API_URL };

const answer = (answers: Record<string, unknown>) => Response.json({ model: THREAD_ROUTER_MODEL, answers, usage: { input_tokens: 1, output_tokens: 0 } });
/** The subject call's requests, kept apart from the judge's: every decision makes one of each. */
const subjectCalls: Array<{ body: any; auth: string | null }> = [];
/** The subject call says: no thread is about the message. */
const noSubject: Jev = (body) => answer(Object.fromEntries(Object.keys(body.questions).map((name) => [name, { type: 'noul', noul: 0.01 }])));
let subjects: Jev = noSubject;
/** The model says: this continues a thread (`choice` names it when several were sent). */
const continues = (choice?: string): Jev => () =>
  answer({
    continues: { type: 'noul', noul: 0.96 },
    light: { type: 'noul', noul: 0.1 },
    ...(choice ? { thread: { type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.93 } } } : {}),
  });
/** The model says: new work that fits no thread. */
const newWork: Jev = (body) =>
  answer({
    continues: { type: 'noul', noul: 0.04 },
    light: { type: 'noul', noul: 0.05 },
    ...(body.questions.thread ? { thread: { type: 'choice', choice: 'A', confidence: 0.2, probabilities: { A: 0.4 } } } : {}),
  });
/** The model says: fits no thread, and needs no work of its own. */
const smallTalk: Jev = (body) =>
  answer({
    continues: { type: 'noul', noul: 0.08 },
    light: { type: 'noul', noul: 0.95 },
    ...(body.questions.thread ? { thread: { type: 'choice', choice: 'A', confidence: 0.2, probabilities: { A: 0.4 } } } : {}),
  });

async function req(method: string, path: string, token: string, body?: unknown) {
  const res = await app.request(`/v1/projects/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

/** A person's message through the real route; plain (`continue_thread`) unless `opts` says otherwise. */
const post = (text: string, opts: { messageId?: string; threadRootId?: string; plain?: boolean } = {}) =>
  req('POST', '/bots/ledger/messages', key, {
    message_id: opts.messageId ?? crypto.randomUUID(),
    text,
    ...(opts.threadRootId ? { thread_root_id: opts.threadRootId } : {}),
    ...(opts.threadRootId || opts.plain === false ? {} : { continue_thread: true }),
  });

/** Run a message's routing job once, as the queue would. */
async function route(messageId: string) {
  const [job] = await db.select().from(jobQueue).where(and(eq(jobQueue.queue, AGENT_CHAT_QUEUE), eq(jobQueue.jobKey, `agent-chat-msg:${messageId}`)));
  expect(job).toBeDefined();
  await routeAgentChatMessage({ payload: job!.payload, attempts: 1, maxAttempts: job!.maxAttempts });
  await db.update(jobQueue).set({ status: 'done' }).where(eq(jobQueue.jobId, job!.jobId));
}

const workerOf = async (root: string) =>
  (await db.select().from(agentChatRuns).where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread'), eq(agentChatRuns.threadRootId, root))).orderBy(asc(agentChatRuns.createdAt))).at(-1)!;

/** Every message of the chat `seconds` older, as the clock would make them. */
const ageChat = (seconds: number) =>
  db.execute(sql`update kortix.agent_chat_messages set created_at = created_at - make_interval(secs => ${seconds}) where chat_id = ${chatId}::uuid`);

/** No busy thread in the chat: every worker done, every routing job settled. */
async function quiet() {
  await db.update(agentChatRuns).set({ status: 'done' }).where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'thread')));
  await db.update(jobQueue).set({ status: 'done' }).where(and(eq(jobQueue.queue, AGENT_CHAT_QUEUE), eq(jobQueue.status, 'queued')));
}

const tokens = new Map<string, string>();

/** The worker posts its answer in its thread, as `kortix board post` does; then the chat is quiet unless `working`. */
async function reply(worker: string, text: string, working = false) {
  let token = tokens.get(worker);
  if (!token) {
    await db.insert(sessionSandboxes).values({ sandboxId: worker, sessionId: worker, accountId: ACCOUNT, projectId: PROJECT, status: 'active', config: {}, metadata: {} });
    token = (await createAccountToken({ accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId: worker, name: 'thread-router-session' })).secretKey;
    tokens.set(worker, token);
  }
  const posted = await req('POST', `/sessions/${worker}/chat-messages`, token, { text });
  expect(posted.status).toBe(201);
  if (!working) await quiet();
}

/** A thread the Agent answered: its root, and its worker's session. `working`: the worker's run still runs. */
async function answeredThread(text: string, answerText: string, working = false): Promise<{ root: string; worker: string }> {
  const first = await post(text, { plain: false });
  expect([first.status, first.body.message.thread_root_id]).toEqual([201, null]);
  const root = first.body.message.message_id as string;
  chatId = first.body.message.chat_id;
  await route(root);
  const worker = (await workerOf(root)).sessionId;
  await reply(worker, answerText, working);
  return { root, worker };
}

const deliveriesOf = async (messageId: string) =>
  db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat:msg:${messageId}`));

beforeAll(async () => {
  for (const level of ['info', 'warn', 'error'] as const) {
    const real = logger[level].bind(logger);
    spyOn(logger, level).mockImplementation(((message: string, ...rest: unknown[]) => {
      if (String(message).includes('thread router')) routerLogs.push(JSON.stringify([message, ...rest]));
      return (real as (...args: unknown[]) => unknown)(message, ...rest);
    }) as never);
  }
  config.TYPESAFE_API_KEY = 'jev-test-key';
  config.TYPESAFE_API_URL = VENDOR;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(VENDOR)) return realFetch(input as never, init);
    const body = JSON.parse(String(init?.body ?? '{}'));
    const auth = new Headers(init?.headers).get('authorization');
    // The judge always asks `continues`; the subject call asks one question a thread.
    if (!body.questions?.continues) {
      subjectCalls.push({ body, auth });
      return await subjects(body);
    }
    jevCalls.push({ body, auth });
    return await jev(body);
  }) as typeof fetch;

  upstream = createLocalGitUpstream('thread-router', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'thread-router-test' });
  await db.insert(projects).values({ splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'thread-router', repoUrl: upstream.repoUrl, metadata: { experimental: { kortix_v2_ux: true } } });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    { userId: A, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const },
    { accountId: ACCOUNT, projectId: PROJECT, userId: A, projectRole: 'member' as const },
  ]);
  await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId: A, grantedBy: OWNER });
  key = (await createAccountToken({ accountId: ACCOUNT, userId: A, name: 'thread-router-test', agentGrant: null as any })).secretKey;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  config.TYPESAFE_API_KEY = realConfig.key;
  config.TYPESAFE_API_URL = realConfig.url;
  await db.execute(sql`delete from kortix.session_lifecycle_commands where account_id = ${ACCOUNT}::uuid`);
  await db.delete(jobQueue).where(eq(jobQueue.queue, AGENT_CHAT_QUEUE));
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

describe('the thread router picks the thread of a plain message', () => {
  // Shared in order: the deck thread and the invoice thread, both answered.
  let deck = { root: '', worker: '' };
  let invoice = { root: '', worker: '' };

  test('a follow-up after the idle window joins its thread and reaches the same worker; the model sees no id', async () => {
    deck = await answeredThread('Make a 3-slide deck about the Q1 plan', 'Done. Title slide, three goals, a timeline.');
    // 20 minutes later: the router decides, not the clock.
    await ageChat(20 * 60);
    jev = continues();
    const calls = jevCalls.length;
    const creates = createCalls.length;
    const next = await post('make the title bigger');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, deck.root]);
    expect(jevCalls.length).toBe(calls + 1);

    const call = jevCalls.at(-1)!;
    expect(call.auth).toBe('Bearer jev-test-key');
    expect(call.body.model).toBe(THREAD_ROUTER_MODEL);
    expect(call.body.state.message).toBe('make the title bigger');
    expect(Object.keys(call.body.state.threads)).toEqual(['A']);
    expect(call.body.state.threads.A).toMatchObject({ topic: 'Make a 3-slide deck about the Q1 plan', status: 'the agent answered' });
    // One thread: no choice is asked. Each thread also gets its own question about the subject.
    expect(Object.keys(call.body.questions).sort()).toEqual(['continues', 'fits_A', 'light']);
    const sent = JSON.stringify(call.body);
    for (const id of [deck.root, deck.worker, chatId, PROJECT, ACCOUNT, A]) expect(sent.includes(id)).toBe(false);

    const nextId = next.body.message.message_id as string;
    await route(nextId);
    expect(createCalls.length).toBe(creates);
    expect((await deliveriesOf(nextId)).map((command) => [command.commandType, command.sessionId])).toEqual([['continue_session', deck.worker]]);
  });

  test('with two threads the model picks by letter, and an older thread wins over the newest', async () => {
    await reply(deck.worker, 'Bigger title.');
    invoice = await answeredThread('Fix the failing invoice export test', 'Fixed: the date format in the header.');
    await ageChat(60);
    // Newest first: the invoice thread is A, the deck thread is B.
    jev = continues('B');
    const next = await post('swap goal two and goal three on slide 2');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, deck.root]);
    const call = jevCalls.at(-1)!;
    expect(Object.keys(call.body.state.threads)).toEqual(['A', 'B']);
    expect(call.body.state.threads.A.topic).toBe('Fix the failing invoice export test');
    expect(Object.keys(call.body.questions.thread.criteria)).toEqual(['A', 'B']);
  });

  test('new work right after an answer starts a new thread, where the time rules would have continued', async () => {
    const fresh = await answeredThread('What is 2 + 2?', 'It is 4.');
    await ageChat(30);
    jev = newWork;
    const next = await post('Research three kiln suppliers and compare prices');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, null]);
    // Three more within seconds: the new thread is unanswered, so they join it with no call.
    const calls = jevCalls.length;
    const root = next.body.message.message_id as string;
    for (const text of ['only shops in Portugal', 'and add delivery times', 'thanks']) {
      const more = await post(text);
      expect([more.status, more.body.message.thread_root_id]).toEqual([201, root]);
    }
    expect(jevCalls.length).toBe(calls);
    expect(fresh.root).not.toBe(root);
    await route(root);
    await reply((await workerOf(root)).sessionId, 'Three suppliers compared.');
  });

  test('the session list leaves the thread workers out, and lists only them for the label agent-chat, each with its topic', async () => {
    const { loadProjectSessionInventory } = await import('../projects/lib/session-list');
    const list = async (labels: string[] | null) =>
      (
        await loadProjectSessionInventory({
          projectId: PROJECT,
          accountId: ACCOUNT,
          userId: A,
          scope: 'visible',
          boundCredentialSessionId: null,
          canListSessions: true,
          probeManageCapability: async () => false,
          filter: { parent: 'root', labels },
        })
      ).items.map((item) => item.row);
    const idOf = (row: { sessionId: string }): string => row.sessionId;
    const plain = (await list(null)).map(idOf);
    expect(plain).not.toContain(deck.worker);

    const chat = await list(['agent-chat']);
    expect(chat.map(idOf)).toContain(deck.worker);
    expect(chat.map(idOf)).toContain(invoice.worker);
    const topic = (chat.find((row) => idOf(row) === deck.worker) as any).metadata.agent_chat_topic;
    expect(typeof topic).toBe('string');
    expect(topic.length).toBeGreaterThan(0);
    expect(topic.length).toBeLessThanOrEqual(120);
  });

  test('small talk that fits no thread stays where the time rules put it: no new worker', async () => {
    const last = await answeredThread('What time is it?', 'It is 14:05.');
    await ageChat(30);
    jev = smallTalk;
    const calls = jevCalls.length;
    const next = await post('what is my name');
    expect(jevCalls.length).toBe(calls + 1);
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, last.root]);
    await route(next.body.message.message_id);
    await reply(last.worker, 'You are Alex.');
  });

  test('a pick of a thread that is at work reaches its worker: no second thread for the same work', async () => {
    const busy = await answeredThread('Build a landing page for the pottery workshop', 'On it. Setting up the page first.', true);
    await ageChat(120);
    // Its worker runs and has posted: the time rules alone start a new thread here.
    jev = continues('A');
    const creates = createCalls.length;
    const next = await post('use green as the main color, not blue');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, busy.root]);
    const nextId = next.body.message.message_id as string;
    await route(nextId);
    expect(createCalls.length).toBe(creates);
    expect((await deliveriesOf(nextId)).map((command) => command.sessionId)).toEqual([busy.worker]);
    await reply(busy.worker, 'Green it is.');
  });

  test('a decision that missed a message stored meanwhile is dropped: the time rules decide', async () => {
    const sale = await answeredThread('Plan the spring sale', 'Planned: three weeks, two offers.');
    const manual = await answeredThread('Write the kiln manual', 'Written: 12 pages.');
    await ageChat(60);
    jev = async () => {
      // While the model thinks, the sale thread's worker posts: the chat's last thread is now the sale thread.
      await reply(sale.worker, 'One more note on the sale: the banner is ready.');
      // The model saw the manual thread as the newest (A) and picks it.
      return continues('A')({});
    };
    const calls = jevCalls.length;
    const next = await post('add a section about cooling');
    expect(jevCalls.length).toBe(calls + 1);
    expect(jevCalls.at(-1)!.body.state.threads.A.topic).toBe('Write the kiln manual');
    // The pick was made without the worker's post: it is dropped, and the time rules continue the last thread.
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, sale.root]);
    expect(next.body.message.thread_root_id).not.toBe(manual.root);
    await route(next.body.message.message_id);
    await reply(sale.worker, 'Added.');
  });

  test('a picked thread whose worker is done takes the message only while the chat has a place for a running worker', async () => {
    await ageChat(20 * 60);
    const seqNow = async () => Number([...(await db.execute<{ seq: string }>(sql`select last_message_seq as seq from kortix.agent_chats where chat_id = ${chatId}::uuid`))][0]!.seq);
    const [picked, ...others] = await routerThreads(chatId, await seqNow());
    expect(others.length).toBeGreaterThanOrEqual(AGENT_CHAT_RUNNING_THREADS_MAX - 1);
    // As many other workers run as the chat may run at once.
    const full = await db.execute<{ root: string }>(sql`
      update kortix.agent_chat_runs set status = 'running'
       where run_id in (select run_id from kortix.agent_chat_runs
                         where chat_id = ${chatId}::uuid and trigger = 'thread' and thread_root_id <> ${picked!.root}::uuid
                         order by created_at desc limit ${AGENT_CHAT_RUNNING_THREADS_MAX})
      returning thread_root_id::text as root`);
    expect([...full].length).toBe(AGENT_CHAT_RUNNING_THREADS_MAX);
    jev = continues('A');
    const calls = jevCalls.length;
    const held = await post('one more change to that one');
    expect(jevCalls.length).toBe(calls + 1);
    // Past the idle window the time rules start a thread, which waits for a place like any new thread.
    expect([held.status, held.body.message.thread_root_id]).toEqual([201, null]);
    await quiet();
    await route(held.body.message.message_id);
    await reply((await workerOf(held.body.message.message_id)).sessionId, 'Done.');

    // With a place free the same pick joins its thread.
    await ageChat(20 * 60);
    const newest = (await routerThreads(chatId, await seqNow()))[0]!;
    const joined = await post('and again');
    expect([joined.status, joined.body.message.thread_root_id]).toEqual([201, newest.root]);
    await route(joined.body.message.message_id);
    await reply((await workerOf(newest.root)).sessionId, 'Again done.');
  });
});

describe('the router never loses or misfiles a message', () => {
  const failures: Array<[string, Jev]> = [
    [
      'a timeout',
      async () => {
        // What `AbortSignal.timeout` rejects the call with.
        throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
      },
    ],
    ['a refusal', () => new Response('{"detail":"nope"}', { status: 429 })],
    ['a body that is no JSON', () => new Response('<html>', { status: 200 })],
    [
      'a probability out of range',
      () => answer({ continues: { type: 'noul', noul: 7 }, light: { type: 'noul', noul: 0.1 }, thread: { type: 'choice', choice: 'A', confidence: 1, probabilities: { A: 0.9 } } }),
    ],
    [
      'a thread that was not sent',
      () => answer({ continues: { type: 'noul', noul: 0.99 }, light: { type: 'noul', noul: 0.1 }, thread: { type: 'choice', choice: 'Z', confidence: 1, probabilities: { Z: 1 } } }),
    ],
  ];

  for (const [name, failure] of failures) {
    test(`${name}: the time rules decide, and the message is stored once`, async () => {
      const last = await answeredThread(`Question before ${name}`, 'Answered.');
      await ageChat(60);
      jev = failure;
      const calls = jevCalls.length;
      const id = crypto.randomUUID();
      const next = await post('a follow-up', { messageId: id });
      expect(jevCalls.length).toBe(calls + 1);
      // One minute after an answer the time rules continue the last thread.
      expect([next.status, next.body.message.thread_root_id]).toEqual([201, last.root]);
      expect(await db.$count(agentChatMessages, eq(agentChatMessages.messageId, id))).toBe(1);
      // The same failure after the idle window: the last thread, answered and quiet, still takes it.
      await route(id);
      await reply(last.worker, 'Again.');
      await ageChat(20 * 60);
      const late = await post('much later');
      expect([late.status, late.body.message.thread_root_id]).toEqual([201, last.root]);
      await route(late.body.message.message_id);
      await reply(last.worker, 'Ok.');
    });
  }

  test('a retry of a stored message asks nothing again and keeps its thread', async () => {
    const last = await answeredThread('Draft the launch email', 'Drafted.');
    await ageChat(20 * 60);
    jev = continues('A');
    const id = crypto.randomUUID();
    const first = await post('shorter subject line', { messageId: id });
    expect(first.body.message.thread_root_id).toBe(last.root);
    const calls = jevCalls.length;
    jev = newWork;
    const again = await post('shorter subject line', { messageId: id });
    expect([again.status, again.body.message.thread_root_id]).toEqual([200, last.root]);
    expect(jevCalls.length).toBe(calls);
    await route(id);
    await reply(last.worker, 'Shorter.');
  });
});

describe('a thread whose session is gone', () => {
  test('a message that cannot reach its worker gets a new worker for the same thread, with no notice; a delivery that waits changes nothing', async () => {
    const gone = await answeredThread('Summarize the supplier call', 'Summary: two open points.');
    await ageChat(20 * 60);
    jev = continues('A');
    const next = await post('add the delivery dates to it');
    expect(next.body.message.thread_root_id).toBe(gone.root);
    const id = next.body.message.message_id as string;
    await route(id);
    // Still queued: nothing to settle.
    expect(await settleUndeliveredThreadMessage(id, gone.worker)).toBe(false);
    expect((await workerOf(gone.root)).status).toBe('running');
    // The lifecycle gave the delivery up: the session's box no longer exists.
    await db
      .update(sessionLifecycleCommands)
      .set({ status: 'dead_lettered', lastError: 'that session no longer exists' })
      .where(eq(sessionLifecycleCommands.idempotencyKey, `agent-chat:msg:${id}`));
    expect(await settleUndeliveredThreadMessage(id, gone.worker)).toBe(true);
    expect((await workerOf(gone.root)).status).toBe('failed');
    const notices = () => db.$count(agentChatMessages, and(eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.source, 'notice'), eq(agentChatMessages.threadRootId, gone.root)));
    expect(await notices()).toBe(0);
    // The message is routed again, to a new worker of the same thread whose first prompt holds the thread and the message.
    const replaces = () => db.select().from(jobQueue).where(and(eq(jobQueue.queue, AGENT_CHAT_QUEUE), eq(jobQueue.jobKey, `agent-chat-msg:${id}:replace:${gone.worker}`)));
    const [job] = await replaces();
    expect(job!.payload).toMatchObject({ message_id: id, replace: true });
    const creates = createCalls.length;
    await routeAgentChatMessage({ payload: job!.payload, attempts: 1, maxAttempts: job!.maxAttempts });
    expect(createCalls.length).toBe(creates + 1);
    const prompt = JSON.stringify(createCalls.at(-1));
    expect(prompt).toContain('Summarize the supplier call');
    expect(prompt).toContain('add the delivery dates to it');
    // Seen again, the same failure starts nothing more.
    await settleUndeliveredThreadMessage(id, gone.worker);
    expect((await replaces()).length).toBe(1);
    expect(await notices()).toBe(0);
    await quiet();
  });
});

describe('a thread whose box an earlier local tunnel made', () => {
  test('the message starts a new worker for the same thread, and no delivery goes to the box that cannot answer', async () => {
    const old = await answeredThread('List the kiln suppliers', 'Three suppliers listed.');
    await ageChat(20 * 60);
    const url = config.KORTIX_URL;
    // This stack runs on a quick tunnel; the thread's box was made under another one.
    config.KORTIX_URL = 'https://new-tunnel.trycloudflare.com';
    await db.update(sessionSandboxes).set({ config: { devTunnelUrl: 'https://old-tunnel.trycloudflare.com' } }).where(eq(sessionSandboxes.sessionId, old.worker));
    try {
      jev = continues('A');
      const creates = createCalls.length;
      const next = await post('add their phone numbers');
      expect(next.body.message.thread_root_id).toBe(old.root);
      const id = next.body.message.message_id as string;
      await route(id);
      expect(createCalls.length).toBe(creates + 1);
      expect(await deliveriesOf(id)).toEqual([]);
      // The old run is ended: the thread holds one place, not two.
      expect(await db.$count(agentChatRuns, and(eq(agentChatRuns.sessionId, old.worker), eq(agentChatRuns.status, 'running')))).toBe(0);
      // The new worker's first prompt carries the thread and the message.
      const prompt = JSON.stringify(createCalls.at(-1));
      expect(prompt).toContain('add their phone numbers');
      expect(prompt).toContain('List the kiln suppliers');
    } finally {
      config.KORTIX_URL = url;
      await quiet();
    }
  });
});

describe('no text leaves when the router is off', () => {
  test('an explicit reply and a message without `continue_thread` never ask the router', async () => {
    const last = await answeredThread('Translate the welcome page', 'Translated.');
    await ageChat(60);
    jev = continues('A');
    const calls = jevCalls.length;
    const explicit = await post('keep product names in English', { threadRootId: last.root });
    expect(explicit.body.message.thread_root_id).toBe(last.root);
    const top = await post('A new top-level message', { plain: false });
    expect(top.body.message.thread_root_id).toBeNull();
    expect(jevCalls.length).toBe(calls);
    await route(explicit.body.message.message_id);
    await route(top.body.message.message_id);
    await reply(last.worker, 'Kept.');
    await reply((await workerOf(top.body.message.message_id)).sessionId, 'Ok.');
  });

  test('without a key, or with a key dotenvx could not decrypt, the time rules decide alone', async () => {
    const last = await answeredThread('Name the spring glaze', 'Named: Moss.');
    // The router would start a new thread; the time rules go back to the last one.
    jev = newWork;
    const calls = jevCalls.length;
    for (const value of ['', 'encrypted:BDh2…']) {
      await ageChat(20 * 60);
      config.TYPESAFE_API_KEY = value;
      const next = await post(`with key "${value.slice(0, 9)}"`);
      expect([next.status, next.body.message.thread_root_id]).toEqual([201, last.root]);
      await route(next.body.message.message_id);
      await reply(last.worker, 'Ok.');
    }
    config.TYPESAFE_API_KEY = 'jev-test-key';
    expect(jevCalls.length).toBe(calls);
  });

  test('inside the EU data boundary the time rules decide alone', async () => {
    const last = await answeredThread('Name the autumn glaze', 'Named: Rust.');
    await ageChat(20 * 60);
    await db.update(accounts).set({ dataBoundary: 'eu' }).where(eq(accounts.accountId, ACCOUNT));
    try {
      jev = newWork;
      const calls = jevCalls.length;
      const next = await post('a follow-up from inside the boundary');
      expect([next.status, next.body.message.thread_root_id]).toEqual([201, last.root]);
      expect(jevCalls.length).toBe(calls);
      await route(next.body.message.message_id);
      await reply(last.worker, 'Ok.');
    } finally {
      await db.update(accounts).set({ dataBoundary: null }).where(eq(accounts.accountId, ACCOUNT));
    }
  });
});

describe('the candidate threads', () => {
  test('newest first, at most five; a thread that waits for its worker is one, a thread whose worker failed is none', async () => {
    // A thread whose worker has not started: stored, not routed yet.
    const waiting = await post('A thread that still waits for its worker', { plain: false });
    const [chat] = await db.execute<{ seq: string }>(sql`select last_message_seq as seq from kortix.agent_chats where chat_id = ${chatId}::uuid`);
    const threads = await routerThreads(chatId, Number(chat!.seq));
    expect(threads.length).toBe(5);
    expect(threads[0]).toMatchObject({ root: waiting.body.message.message_id, status: 'waiting', latest: ['Person: A thread that still waits for its worker'] });
    for (const thread of threads) {
      expect(thread.topic.length).toBeGreaterThan(0);
      expect(thread.latest.length).toBeGreaterThan(0);
      expect(thread.latest.length).toBeLessThanOrEqual(3);
      expect(thread.latest.every((line) => /^(Person|Agent|Notice): /.test(line))).toBe(true);
    }
    const idle = threads.map((thread) => thread.idleMs);
    expect([...idle].sort((a, b) => a - b)).toEqual(idle);

    // A thread whose last word is a notice reads as stopped.
    const stoppedRoot = threads[1]!.root;
    expect(await postThreadNotice(chatId, stoppedRoot, `router-test:${stoppedRoot}`, 'Ledger stopped before it finished. Reply to try again.')).toBe(true);
    const after = await routerThreads(chatId, Number(chat!.seq) + 1);
    expect(after.find((thread) => thread.root === stoppedRoot)).toMatchObject({ status: 'stopped' });
    expect(after.find((thread) => thread.root === stoppedRoot)!.latest.at(-1)).toMatch(/^Notice: /);
    // A thread whose worker failed is no place to continue.
    const failedRoot = threads[2]!.root;
    await db.update(agentChatRuns).set({ status: 'failed' }).where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.threadRootId, failedRoot)));
    expect((await routerThreads(chatId, Number(chat!.seq) + 1)).map((thread) => thread.root)).not.toContain(failedRoot);
    // Two weeks later none is a candidate.
    await ageChat(15 * 24 * 3600);
    expect(await routerThreads(chatId, Number(chat!.seq))).toEqual([]);
  });
});

describe('every thread of the chat', () => {
  // The chat's earlier threads are two weeks old by now: these six are its only candidates.
  let stand = { root: '', worker: '' };
  const seqNow = async () => Number([...(await db.execute<{ seq: string }>(sql`select last_message_seq as seq from kortix.agent_chats where chat_id = ${chatId}::uuid`))][0]!.seq);
  /** The subject call says: only the thread whose topic holds `word` is about the message. */
  const aboutTopic = (word: string): Jev => (body) =>
    answer(Object.fromEntries(Object.entries<any>(body.questions).map(([name, question]) => [name, { type: 'noul', noul: String(question.instructions.thread.topic).includes(word) ? 0.94 : 0.01 }])));

  test('a question that stands by itself joins the thread about its subject, also one older than the newest five; its worker gets it', async () => {
    stand = await answeredThread('Plan the Northwind Pottery market stand', 'Here is the stand plan: a 3 by 3 metre layout.');
    await reply(stand.worker, 'Noted.', true);
    const said = await post('put the till on the left', { threadRootId: stand.root });
    expect(said.status).toBe(201);
    await route(said.body.message.message_id);
    await reply(stand.worker, 'The till is on the left now.');
    for (const n of [1, 2, 3, 4, 5]) await answeredThread(`Sort the receipts of month ${n}`, `Month ${n} is sorted.`);
    await ageChat(20 * 60);

    const pool = await routerPool(chatId, await seqNow());
    const at = pool.findIndex((thread) => thread.root === stand.root);
    expect(at).toBe(5);
    expect(pool[at]).toMatchObject({ topic: 'Plan the Northwind Pottery market stand', status: 'done' });

    // The judge of the newest five sees a new, self-contained question. The subject call finds the sixth thread.
    subjects = aboutTopic('market stand');
    jev = newWork;
    const [calls, asks, creates] = [jevCalls.length, subjectCalls.length, createCalls.length];
    const next = await post('How wide is the Northwind market stand?');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, stand.root]);
    // Two calls, side by side: no third.
    expect([jevCalls.length, subjectCalls.length]).toEqual([calls + 1, asks + 1]);

    const asked = subjectCalls.at(-1)!;
    expect(asked.auth).toBe('Bearer jev-test-key');
    // The state is the message alone: each question carries its own thread.
    expect(asked.body.state).toEqual({ message: 'How wide is the Northwind market stand?' });
    expect(Object.keys(asked.body.questions)).toEqual(pool.map((_, index) => `T${index + 1}`));
    expect(asked.body.questions.T6.instructions.thread).toEqual({
      topic: 'Plan the Northwind Pottery market stand',
      last_active: expect.any(String),
      latest_messages: [expect.any(String), 'Person: put the till on the left', 'Agent: The till is on the left now.'],
    });
    expect(Object.keys(jevCalls.at(-1)!.body.state.threads)).toEqual(['A', 'B', 'C', 'D', 'E']);
    for (const sent of [JSON.stringify(asked.body), JSON.stringify(jevCalls.at(-1)!.body)]) {
      for (const id of [stand.root, stand.worker, chatId, PROJECT, ACCOUNT, A]) expect(sent.includes(id)).toBe(false);
    }

    const nextId = next.body.message.message_id as string;
    await route(nextId);
    expect(createCalls.length).toBe(creates);
    expect((await deliveriesOf(nextId)).map((command) => [command.commandType, command.sessionId])).toEqual([['continue_session', stand.worker]]);
    await reply(stand.worker, 'Three metres.');
  });

  test('a thread whose agent is at work takes a question on its subject too: no second session', async () => {
    await reply(stand.worker, 'Drawing the stand.', true);
    await db.update(agentChatRuns).set({ status: 'running' }).where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.threadRootId, stand.root)));
    await ageChat(20 * 60);
    subjects = aboutTopic('market stand');
    jev = newWork;
    const creates = createCalls.length;
    const next = await post('What does a Northwind market stand cost per day?');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, stand.root]);
    await route(next.body.message.message_id);
    expect(createCalls.length).toBe(creates);
    expect((await deliveriesOf(next.body.message.message_id)).map((command) => command.sessionId)).toEqual([stand.worker]);
    await reply(stand.worker, 'About 40 euros.');
  });

  test('the thread about the subject has no place (the chat is at its limit of running workers): new work, never another thread', async () => {
    // The last thread is fresh and answered: the time rules alone would continue it.
    const other = await answeredThread('Order new kiln shelves', 'Ordered.');
    const pool = await routerPool(chatId, await seqNow());
    expect(pool[0]!.root).toBe(other.root);
    const busy = pool.filter((thread) => thread.topic.startsWith('Sort the receipts')).map((thread) => thread.root);
    expect(busy.length).toBe(5);
    await db.update(agentChatRuns).set({ status: 'running' }).where(and(eq(agentChatRuns.chatId, chatId), inArray(agentChatRuns.threadRootId, busy)));
    try {
      subjects = aboutTopic('Plan the Northwind');
      jev = newWork;
      const next = await post('How tall is the Northwind stand?');
      expect([next.status, next.body.message.thread_root_id]).toEqual([201, null]);
    } finally {
      await db.update(agentChatRuns).set({ status: 'done' }).where(and(eq(agentChatRuns.chatId, chatId), inArray(agentChatRuns.threadRootId, busy)));
    }
    await quiet();
  });

  test('a thread whose worker has not started takes a message on its subject: the one worker gets both', async () => {
    const waiting = await post('Design the Northwind winter catalogue', { plain: false });
    const root = waiting.body.message.message_id as string;
    // Another thread is the chat's last one, and answered: only the subject can lead to the waiting thread.
    await answeredThread('Count the stock of glaze', 'Counted.');
    await ageChat(20 * 60);
    subjects = aboutTopic('winter catalogue');
    jev = newWork;
    const next = await post('Which paper for the winter catalogue?');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, root]);
    // The thread's worker starts once, and its first prompt holds both messages.
    const creates = createCalls.length;
    await route(root);
    expect(createCalls.length).toBe(creates + 1);
    const prompt = JSON.stringify(createCalls.at(-1));
    expect(prompt).toContain('Design the Northwind winter catalogue');
    expect(prompt).toContain('Which paper for the winter catalogue?');
    await quiet();
  });

  test('no thread is about the message: a new thread, in the same two calls', async () => {
    await ageChat(20 * 60);
    subjects = noSubject;
    jev = newWork;
    const [calls, asks] = [jevCalls.length, subjectCalls.length];
    const next = await post('Draft the yearly tax letter');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, null]);
    expect([jevCalls.length, subjectCalls.length]).toEqual([calls + 1, asks + 1]);
    await route(next.body.message.message_id);
    await reply((await workerOf(next.body.message.message_id)).sessionId, 'The letter is drafted.');
  });

  test.each([
    ['refuses', () => new Response('{"error":"nope"}', { status: 503 })],
    ['answers for too few threads', () => answer({})],
    ['fails', () => { throw new TypeError('fetch failed'); }],
  ] as Array<[string, Jev]>)('a subject call that %s changes nothing: the judge of the newest five decides', async (_name, broken) => {
    await ageChat(20 * 60);
    subjects = broken;
    jev = continues('A');
    const newest = (await routerThreads(chatId, await seqNow()))[0]!;
    const calls = jevCalls.length;
    const next = await post('one more line at the end');
    expect([next.status, next.body.message.thread_root_id]).toEqual([201, newest.root]);
    expect(jevCalls.length).toBe(calls + 1);
    await route(next.body.message.message_id);
    await reply((await workerOf(newest.root)).sessionId, 'Added the line.');
    subjects = noSubject;
  });
});

describe('the logs', () => {
  test('the router logged its calls and failures, and no message, key or vendor body', () => {
    const all = routerLogs.join('\n');
    expect(routerLogs.length).toBeGreaterThan(10);
    expect(all).toContain('"upstream_status":429');
    expect(all).toContain('"decision":"thread"');
    expect(all).toContain('"call":"subject"');
    expect(all).toContain('"subjects":true');
    expect(all).toContain('"subjects":false');
    for (const secret of ['jev-test-key', 'nope', 'make the title bigger', 'a follow-up', 'Q1 plan', 'Northwind', 'the till', 'Bearer']) expect(all.includes(secret)).toBe(false);
  });
});
