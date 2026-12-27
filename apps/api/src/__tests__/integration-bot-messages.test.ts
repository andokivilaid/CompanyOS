/**
 * Integration test (real local DB, real routes, real git): the DM of a Bot
 * chat (flag `kortix_v2_ux`, projects/lib/agent-bots/messages.ts).
 *
 * People: OWNER (account owner), A (a member with a grant on `ledger` and a
 * chat with it), B (a member with a grant and no chat).
 *
 * - A person's prompt into the chat session (`POST …/prompts`) is stored once,
 *   keyed on the prompt's id, also when the client retries it. A prompt into a
 *   task session is no DM message.
 * - The chat session and a task session of the chat post with their own token
 *   (`POST …/sessions/:id/chat-messages`, `kortix board post`). Another
 *   session's token is `403 bot_forbidden`; a session that is no part of a
 *   chat is `404 bot_not_found`. A retry with the same `message_id` is one row.
 * - History: oldest first, paged back by `seq` (`before`, `limit`,
 *   `has_more`), filtered by `q`. The person reads the same DM through
 *   `GET /bots/:botId/messages`; B has no chat (`404`).
 * - Turn end (`settleTurnReply`): a turn that posted gets nothing more, also
 *   when its last text differs; a turn a person asked for that ended well with
 *   no post gets its last text once; a turn a platform notice started, a
 *   failed or stopped one, a task session and an end with no turn id get
 *   nothing.
 * - A post with an ```openui block that does not render as written is
 *   `400 bot_invalid` with the reason, and nothing is stored.
 * - A person prompting through an OAuth token joins the DM; the chat
 *   session's own token does not.
 * - `seq` is strictly increasing with no gap, also under concurrent posts.
 * - The sidebar row reads the DM: the last message and the unread mark.
 * - Flag off: `403 feature_disabled`, and nothing stored.
 *
 * Stubbed: session creates (the real ones need a model and a sandbox) and the
 * drain kick of a prompt (it would deliver to a box).
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as realDrain from '../projects/session-lifecycle/drain';

mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));
// The stored session log's last answer. Null (no log) unless a test sets it.
import * as realLastAnswer from '../projects/lib/session-last-answer';
let storedAnswer: string | null = null;
mock.module('../projects/lib/session-last-answer', () => ({
  ...realLastAnswer,
  readLastTurnAnswer: async () => (storedAnswer === null ? null : { id: 'msg_stored', text: storedAnswer, error: null }),
}));

const { accountMembers, accounts, oauthAccessTokens, oauthClients, projectMembers, projectSessionRuntimeContexts, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } = await import('@kortix/db');
const { agentChatMessages, agentChatTasks, agentChats } = await import('@kortix/db/schema');
const { and, asc, eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { grantBotToPerson } = await import('../projects/lib/agent-bots/grants');
const { ensureAgentChat } = await import('../projects/lib/agent-bots/chat');
const { recordAgentChatChildRun } = await import('../projects/lib/agent-bots/runs');
const { AGENT_CHAT_VERSION_CONTEXT_KEY } = await import('../projects/lib/agent-bots/session-hooks');
const { autoPostMessageId, insertPersonMessage, noteStoppedTurns, settleTurnReply } = await import('../projects/lib/agent-bots/messages');
const { createAccountToken } = await import('../repositories/account-tokens');
const { hashSecretKey } = await import('../shared/crypto');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
import type { AgentChatDeps } from '../projects/lib/agent-bots/chat';
import type { LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: ledger
project:
  name: bot-messages
agents:
  ledger:
    title: Ledger
    description: Keeps the books.
    primary: true
    prompt: You keep the books.
    tools: "*"
`;

const FLAGS = { experimental: { kortix_v2_ux: true } };
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const USERS = [OWNER, A, B];
const keys: Record<string, string> = {};
let upstream: LocalGitUpstream;

let chatSession = '';
let chatId = '';
let taskSession = '';
let taskId = '';
let plainSession = '';

async function req(method: string, path: string, key: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/projects/${project}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

async function insertSession(sessionId: string, userId: string, parentSessionId: string | null, metadata: Record<string, unknown> = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: 'ledger',
    status: 'running',
    createdBy: userId,
    visibility: 'private',
    spaceId: null,
    metadata,
    parentSessionId,
  });
}

/** The chat create, faked: one session per idempotency key. */
const chatByKey = new Map<string, string>();
const chatDeps: AgentChatDeps = {
  createSession: (async (command: { idempotencyKey?: string | null; userId: string }) => {
    let sessionId = chatByKey.get(command.idempotencyKey!);
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      chatByKey.set(command.idempotencyKey!, sessionId);
      await insertSession(sessionId, command.userId, null);
      const context = { [AGENT_CHAT_VERSION_CONTEXT_KEY]: 'v-test' };
      await db.insert(projectSessionRuntimeContexts).values({ sessionId, context, byteSize: JSON.stringify(context).length });
    }
    return { row: { sessionId } };
  }) as unknown as NonNullable<AgentChatDeps['createSession']>,
  stopSession: (async () => ({ status: 200 })) as never,
  holdsLiveTurn: async () => false,
};

/** A session's own token, as its box holds it: the token is active while the session's box is. */
async function sessionKey(sessionId: string) {
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active', config: {}, metadata: {} });
  return (await createAccountToken({ accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId, name: 'bot-messages-session' })).secretKey;
}

const rowsOf = async () => db.select().from(agentChatMessages).where(eq(agentChatMessages.chatId, chatId)).orderBy(asc(agentChatMessages.seq));

/** A person's prompt through the real route, as web, mobile and the CLI send it. */
const prompt = (sessionId: string, text: string, clientMessageId = crypto.randomUUID(), parts: unknown[] = [{ type: 'text', text }]) =>
  req('POST', `/sessions/${sessionId}/prompts`, keys[A]!, { client_message_id: clientMessageId, parts });

beforeAll(async () => {
  upstream = createLocalGitUpstream('bot-messages', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-messages-test' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'bot-messages', repoUrl: upstream.repoUrl, metadata: FLAGS },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'bot-messages-off', repoUrl: upstream.repoUrl, metadata: {} },
  ]);
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    ...[A, B].map((userId) => ({ userId, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false })),
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const },
    ...[A, B].map((userId) => ({ accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' as const })),
    { accountId: ACCOUNT, projectId: FLAG_OFF_PROJECT, userId: A, projectRole: 'member' as const },
  ]);
  for (const userId of [A, B]) await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId, grantedBy: OWNER });
  for (const id of USERS) {
    keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'bot-messages-test', agentGrant: null as any })).secretKey;
  }

  // A's chat with ledger, a task session it started, and a session that is no part of a chat.
  const project = (await db.select().from(projects).where(eq(projects.projectId, PROJECT)))[0]!;
  chatSession = (await ensureAgentChat(project, A, { slug: 'ledger', name: 'Ledger', version: 'v-test' }, chatDeps)).session_id!;
  chatId = (await db.select().from(agentChats).where(eq(agentChats.currentSessionId, chatSession)))[0]!.chatId;
  taskSession = crypto.randomUUID();
  await insertSession(taskSession, A, chatSession, { notify_parent: true, spawned_by_session: chatSession });
  await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: taskSession, parentSessionId: chatSession, brief: 'Total the invoices.', notifyParent: true });
  taskId = (await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, taskSession)))[0]!.taskId;
  plainSession = crypto.randomUUID();
  await insertSession(plainSession, A, null);
  keys.chat = await sessionKey(chatSession);
  keys.task = await sessionKey(taskSession);
  keys.plain = await sessionKey(plainSession);
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.session_lifecycle_commands where account_id = ${ACCOUNT}::uuid`);
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

describe('person messages', () => {
  test("a prompt into the chat session is stored once, keyed on the prompt's id, also when the client retries it", async () => {
    const client = crypto.randomUUID();
    const sent = await prompt(chatSession, '  Total the March invoices.  ', client, [
      { type: 'text', text: 'Total the March invoices.' },
      { type: 'file', filename: 'march.csv', mime: 'text/csv', url: 'data:text/csv;base64,YSxiCg==' },
    ]);
    expect(sent.status).toBe(202);
    const again = await prompt(chatSession, 'Total the March invoices.', client);
    expect([again.status, again.body.deduped, again.body.prompt_id]).toEqual([200, true, sent.body.prompt_id]);
    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      messageId: sent.body.prompt_id,
      seq: 1,
      author: 'person',
      source: 'person',
      userId: A,
      sessionId: chatSession,
      taskId: null,
      text: 'Total the March invoices.',
      // A file by its name only: the part's URL is never stored.
      files: [{ path: 'march.csv', kind: 'csv' }],
    });
  });

  test('a prompt into a task session, or by a session token, is no DM message', async () => {
    expect((await prompt(taskSession, 'Use the April rate.')).status).toBe(202);
    const agentPrompt = await req('POST', `/sessions/${chatSession}/prompts`, keys.task!, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'From the task.' }] });
    expect(agentPrompt.status).toBeLessThan(300);
    expect(await rowsOf()).toHaveLength(1);
  });

  test('flag off: nothing is stored', async () => {
    const stored = await insertPersonMessage({
      projectId: PROJECT, projectMetadata: {}, sessionId: chatSession, userId: A, promptId: crypto.randomUUID(), text: 'x', parts: [],
    });
    expect(stored).toBeNull();
    expect(await rowsOf()).toHaveLength(1);
  });
});

describe('agent posts', () => {
  test('the chat session posts with its own token; a retry with the same message_id is the same row', async () => {
    const messageId = crypto.randomUUID();
    const body = { text: 'Which currency?', files: [{ path: '/workspace/out/total.CSV' }], message_id: messageId };
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, body);
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({
      message_id: messageId,
      chat_id: chatId,
      seq: 2,
      author: 'agent',
      source: 'cli',
      user_id: null,
      session_id: chatSession,
      task_id: null,
      text: 'Which currency?',
      files: [{ path: '/workspace/out/total.CSV', kind: 'csv' }],
    });
    const again = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, body);
    expect([again.status, again.body.message.seq]).toEqual([201, 2]);
    expect(await rowsOf()).toHaveLength(2);
  });

  test('a task session of the chat posts to the same DM, with its run and task', async () => {
    const posted = await req('POST', `/sessions/${taskSession}/chat-messages`, keys.task!, { text: 'March total: 4,210 EUR.' });
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({ chat_id: chatId, seq: 3, author: 'agent', source: 'cli', session_id: taskSession, task_id: taskId });
    expect(posted.body.message.run_id).toEqual(expect.any(String));
  });

  test("another session's token is 403 bot_forbidden; a session that is no part of a chat is 404; a person is 403", async () => {
    const foreignToken = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.task!, { text: 'x' });
    expect([foreignToken.status, foreignToken.body.code]).toEqual([403, 'bot_forbidden']);
    const person = await req('POST', `/sessions/${chatSession}/chat-messages`, keys[A]!, { text: 'x' });
    expect([person.status, person.body.code]).toEqual([403, 'bot_forbidden']);
    const plain = await req('POST', `/sessions/${plainSession}/chat-messages`, keys.plain!, { text: 'x' });
    expect([plain.status, plain.body.code]).toEqual([404, 'bot_not_found']);
    const plainRead = await req('GET', `/sessions/${plainSession}/chat-messages`, keys.plain!);
    expect([plainRead.status, plainRead.body.code]).toEqual([404, 'bot_not_found']);
    const empty = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: '' });
    expect([empty.status, empty.body.code]).toEqual([400, 'bot_invalid']);
    // A message id of another message (here: the person's) is no retry.
    const [personRow] = await rowsOf();
    const taken = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'x', message_id: personRow!.messageId });
    expect([taken.status, taken.body.code]).toEqual([400, 'bot_invalid']);
    expect(await rowsOf()).toHaveLength(3);
  });

  test('a Bot with no Kortix API access (`kortix_permissions` none: workspace.read only) still posts to and reads its own DM', async () => {
    const off = (
      await createAccountToken({
        accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId: chatSession, name: 'bot-messages-off-grant',
        agentGrant: { agent: 'ledger', connectors: [], permissions: [] },
      })
    ).secretKey;
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, off, { text: 'Posted with no Kortix API access.' });
    expect([posted.status, posted.body.code]).toEqual([201, undefined]);
    const read = await req('GET', `/sessions/${chatSession}/chat-messages?q=${encodeURIComponent('no Kortix API access')}`, off);
    expect([read.status, read.body.messages?.length]).toEqual([200, 1]);
    // Its task session writes its own plan the same way.
    const taskOff = (
      await createAccountToken({
        accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId: taskSession, name: 'bot-messages-off-grant-task',
        agentGrant: { agent: 'ledger', connectors: [], permissions: [] },
      })
    ).secretKey;
    const plan = await req('PUT', `/sessions/${taskSession}/plan`, taskOff, { steps: [{ title: 'Total the invoices', status: 'in_progress' }] });
    expect([plan.status, plan.body.code, plan.body.steps?.length]).toEqual([200, undefined, 1]);
  });

  test('flag off: 403 feature_disabled', async () => {
    const off = await req('GET', '/bots/ledger/messages', keys[A]!, undefined, FLAG_OFF_PROJECT);
    expect([off.status, off.body.code]).toEqual([403, 'feature_disabled']);
  });
});

describe('turn end', () => {
  /** A person's prompt opens the turn: what the session posts after it belongs to the turn. */
  const openTurn = async (text: string) => expect((await prompt(chatSession, text)).status).toBe(202);
  const autoRows = async () => (await rowsOf()).filter((row) => row.source === 'auto');
  const end = (turnMessageId: string | null, finalText?: string, status: 'idle' | 'error' = 'idle', sessionId = chatSession) =>
    settleTurnReply({ sessionId, status, finalText, turnMessageId });

  test('a turn that posted is answered by its post: its last text is never copied beside it', async () => {
    await openTurn('Compare both months.');
    const before = (await rowsOf()).length;
    expect((await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'April is 12% lower than March.' })).status).toBe(201);
    // The same answer in other words: what the session wrote for itself.
    expect(await end('msg_turn_a', 'I compared both sheets and posted the result: April came in 12% under March.')).toBe('April is 12% lower than March.');
    expect(await end('msg_turn_a')).toBe('April is 12% lower than March.');
    expect((await rowsOf()).length).toBe(before + 1);
    expect(await autoRows()).toEqual([]);
  });

  test('a turn that posted nothing gets its last text once; a re-sent end writes nothing', async () => {
    await openTurn('What did we spend on travel?');
    expect(await end('msg_turn_b', 'Travel: 1,180 EUR in March.')).toBe('Travel: 1,180 EUR in March.');
    expect(await end('msg_turn_b', 'Travel: 1,180 EUR in March.')).toBe('Travel: 1,180 EUR in March.');
    expect((await autoRows()).map((row) => [row.messageId, row.author, row.sessionId, row.text])).toEqual([
      [autoPostMessageId(chatSession, 'msg_turn_b'), 'agent', chatSession, 'Travel: 1,180 EUR in March.'],
    ]);
  });

  test('a post of an earlier turn does not answer this one; the text comes from the stored log when the end carries none', async () => {
    await openTurn('And on software?');
    storedAnswer = 'Software: 640 EUR.';
    try {
      expect(await end('msg_turn_c')).toBe('Software: 640 EUR.');
    } finally {
      storedAnswer = null;
    }
    expect((await autoRows()).length).toBe(2);
  });

  test('a turn a report started may end with nothing to say; one a reminder or a finished sign-in started owes its answer', async () => {
    await openTurn('Keep going.');
    const before = (await autoRows()).length;
    const turnOf = async (source: string, messageId: string) =>
      db.insert(sessionLifecycleCommands).values({
        commandType: 'continue_session', source, status: 'succeeded', projectId: PROJECT, accountId: ACCOUNT, sessionId: chatSession, actorUserId: A,
        idempotencyKey: `test:${messageId}`, payload: { wireMessageId: messageId },
      });
    await turnOf('system:peer-message', 'msg_turn_notice');
    expect(await end('msg_turn_notice', 'The other sheet is still running, nothing to report.')).toBeNull();
    expect((await autoRows()).length).toBe(before);
    await turnOf('trigger:reminder', 'msg_turn_reminder');
    expect(await end('msg_turn_reminder', 'Call the vendor.')).toBe('Call the vendor.');
    await openTurn('Read my inbox.');
    await turnOf('system:connector-connected', 'msg_turn_connected');
    expect(await end('msg_turn_connected', 'Two new invoices.')).toBe('Two new invoices.');
    expect((await autoRows()).length).toBe(before + 2);
  });

  test('a failed or stopped turn posts no half answer; a task session, an end with no turn id and empty text post nothing', async () => {
    await openTurn('Total May too.');
    const before = (await rowsOf()).length;
    storedAnswer = 'May so far: 2,300';
    try {
      expect(await end('msg_turn_d', 'May so far: 2,300', 'error')).toBeNull();
      const turn = { token: 'tok_stop', state: 'active', runtimeSessionId: 'ses_stop', messageId: 'msg_turn_d', startedAtMs: 1 };
      await noteStoppedTurns(chatSession, { activeTurns: { tok_stop: turn } }, new Date());
    } finally {
      storedAnswer = null;
    }
    expect(await end('msg_turn_e', 'Task report.', 'idle', taskSession)).toBeNull();
    expect(await end(null, 'No id.')).toBeNull();
    expect(await end('msg_turn_f', '   ')).toBeNull();
    expect(await end('msg_turn_g', 'Not a chat.', 'idle', plainSession)).toBeNull();
    expect((await rowsOf()).length).toBe(before);
  });
});

describe('a post with generative UI', () => {
  const LINE = 'Software is the larger share: 640 of 820 EUR.';
  const chart = (code: string) => `${LINE}\n\n\`\`\`openui\n${code}\n\`\`\``;

  test('a block that renders is stored as written; one that does not is 400 with the reason, and nothing is stored', async () => {
    const good = chart('root = BarChart(["Software", "Travel"], [s], "the March sheet", "EUR")\ns = Series("Spend", [640, 180])');
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: good });
    expect([posted.status, posted.body.message?.text]).toEqual([201, good]);
    const before = (await rowsOf()).length;
    const refused = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: chart('root = Dashboard("Spend")') });
    expect([refused.status, refused.body.code]).toEqual([400, 'bot_invalid']);
    expect(refused.body.error).toContain('Dashboard');
    expect((await rowsOf()).length).toBe(before);
  });
});

describe('history', () => {
  test('oldest first, paged back by seq; q filters case-insensitively; the person reads the same DM', async () => {
    const all = await rowsOf();
    const newest = await req('GET', `/sessions/${chatSession}/chat-messages?limit=3`, keys.chat!);
    expect(newest.status).toBe(200);
    expect(newest.body.has_more).toBe(true);
    expect(newest.body.messages.map((m: { seq: number }) => m.seq)).toEqual(all.slice(-3).map((row) => Number(row.seq)));
    const older = await req('GET', `/sessions/${chatSession}/chat-messages?limit=3&before=${newest.body.messages[0].seq}`, keys.chat!);
    expect(older.body.messages.map((m: { seq: number }) => m.seq)).toEqual(all.slice(-6, -3).map((row) => Number(row.seq)));
    // A task session reads the whole DM of its chat too.
    const fromTask = await req('GET', `/sessions/${taskSession}/chat-messages?limit=200`, keys.task!);
    expect(fromTask.body).toMatchObject({ has_more: false });
    expect(fromTask.body.messages).toHaveLength(all.length);
    const search = await req('GET', `/sessions/${chatSession}/chat-messages?q=${encodeURIComponent('SOFTWARE')}`, keys.chat!);
    expect(search.body.messages.map((m: { text: string }) => m.text)).toEqual(['And on software?', 'Software: 640 EUR.', expect.stringContaining('Software is the larger share')]);
    // `%` is a character, not a wildcard.
    const percent = await req('GET', `/sessions/${chatSession}/chat-messages?q=${encodeURIComponent('12%')}`, keys.chat!);
    expect(percent.body.messages.map((m: { text: string }) => m.text)).toEqual(['April is 12% lower than March.']);
    const bad = await req('GET', `/sessions/${chatSession}/chat-messages?limit=0`, keys.chat!);
    expect([bad.status, bad.body.code]).toEqual([400, 'bot_invalid']);

    const person = await req('GET', '/bots/ledger/messages?limit=200', keys[A]!);
    expect(person.status).toBe(200);
    expect(person.body.messages).toEqual(fromTask.body.messages);
    const noChat = await req('GET', '/bots/ledger/messages', keys[B]!);
    expect([noChat.status, noChat.body.code]).toEqual([404, 'bot_not_found']);
    const byToken = await req('GET', '/bots/ledger/messages', keys.chat!);
    expect([byToken.status, byToken.body.code]).toEqual([403, 'bot_forbidden']);
  });
});

describe('seq', () => {
  test('strictly increasing with no gap, also under concurrent posts and concurrent retries of one id', async () => {
    const retried = crypto.randomUUID();
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: `Line ${i}` })),
      ...Array.from({ length: 4 }, () => req('POST', `/sessions/${taskSession}/chat-messages`, keys.task!, { text: 'Once.', message_id: retried })),
    ]);
    expect(results.every((res) => res.status === 201)).toBe(true);
    expect(new Set(results.slice(8).map((res) => res.body.message.seq)).size).toBe(1);
    const rows = await rowsOf();
    expect(rows.filter((row) => row.messageId === retried)).toHaveLength(1);
    expect(rows.map((row) => Number(row.seq))).toEqual(rows.map((_, i) => i + 1));
    const [chat] = await db.select().from(agentChats).where(eq(agentChats.chatId, chatId));
    expect(Number(chat!.lastMessageSeq)).toBe(rows.length);
  });
});

describe('sidebar', () => {
  test("the Bot row's last message and unread mark read the DM", async () => {
    const ledger = async () => {
      const list = await req('GET', '/bots', keys[A]!);
      expect(list.status).toBe(200);
      return list.body.bots.find((bot: { bot_id: string }) => bot.bot_id === 'ledger');
    };
    expect((await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'All sheets checked.' })).status).toBe(201);
    // Read on the database's clock, after that post.
    await db.update(agentChats).set({ lastReadAt: sql`now()` }).where(eq(agentChats.chatId, chatId));
    expect(await ledger()).toMatchObject({ unread: false, last_message: { text: 'All sheets checked.', from: 'bot' } });
    // A post from a task session marks the chat unread: the sidebar reads the DM, not the chat session's log.
    expect((await req('POST', `/sessions/${taskSession}/chat-messages`, keys.task!, { text: 'The April sheet is ready.' })).status).toBe(201);
    expect(await ledger()).toMatchObject({ unread: true, last_message: { text: 'The April sheet is ready.', from: 'bot' } });
    expect((await prompt(chatSession, 'Thanks.')).status).toBe(202);
    expect(await ledger()).toMatchObject({ last_message: { text: 'Thanks.', from: 'person' } });
    expect(await db.select().from(agentChatMessages).where(and(eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.text, 'Thanks.')))).toHaveLength(1);
  });

  test('what the Agent posts for "Suggest tasks" is no last message and marks nothing unread, until the person writes', async () => {
    const ledger = async () => (await req('GET', '/bots', keys[A]!)).body.bots.find((bot: { bot_id: string }) => bot.bot_id === 'ledger');
    const say = async (text: string) => expect((await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text })).status).toBe(201);
    await say('The May sheet is ready.');
    await db.update(agentChats).set({ lastReadAt: sql`now()` }).where(eq(agentChats.chatId, chatId));
    await db.insert(sessionLifecycleCommands).values({
      commandType: 'continue_session', source: 'bot', projectId: PROJECT, accountId: ACCOUNT, actorUserId: A, sessionId: chatSession,
      idempotencyKey: `agent-suggest:${chatSession}:1`, payload: { text: 'Look for work.' }, createdAt: sql`now()` as never,
    });
    await say('I looked through Mail: nothing is open.');
    expect(await ledger()).toMatchObject({ unread: false, last_message: { text: 'The May sheet is ready.', from: 'bot' } });
    // The person writes while it looks: the next post may answer them, so it counts.
    expect((await prompt(chatSession, 'Also check June.')).status).toBe(202);
    await say('June is fine.');
    expect(await ledger()).toMatchObject({ unread: true, last_message: { text: 'June is fine.', from: 'bot' } });
  });
});

describe('person messages from other clients', () => {
  test('a person prompting through an OAuth token (Kortix MCP `send_message`) joins the DM; the chat session prompting itself does not', async () => {
    const client = crypto.randomUUID();
    await db.insert(oauthClients).values({ clientId: client, clientSecretHash: hashSecretKey('unused'), name: 'bot-messages', clientType: 'public', scopes: ['kortix'] });
    const access = `kortix_oat_${crypto.randomUUID().replaceAll('-', '')}`;
    await db.insert(oauthAccessTokens).values({
      tokenHash: hashSecretKey(access), clientId: client, userId: A, accountId: ACCOUNT, scopes: ['kortix'], expiresAt: new Date(Date.now() + 3600_000),
    });
    try {
      const sent = await req('POST', `/sessions/${chatSession}/prompts`, access, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'Sent from an MCP client.' }] });
      expect(sent.status).toBe(202);
      const rows = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, sent.body.prompt_id));
      expect(rows.map((row) => [row.author, row.source, row.userId, row.text])).toEqual([['person', 'person', A, 'Sent from an MCP client.']]);

      // The chat session's own token (a pointer note, a task report) is no person.
      const own = await req('POST', `/sessions/${chatSession}/prompts`, keys.chat!, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'From the chat session itself.' }] });
      expect(own.status).toBeLessThan(300);
      expect(await db.select().from(agentChatMessages).where(eq(agentChatMessages.text, 'From the chat session itself.'))).toHaveLength(0);
    } finally {
      await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.clientId, client));
      await db.delete(oauthClients).where(eq(oauthClients.clientId, client));
    }
  });

  test("a person's edit of their queued prompt edits the DM; an agent's edit leaves the DM with what the person wrote", async () => {
    const sent = await prompt(chatSession, 'Total the March invoices.');
    const dmText = async () => (await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, sent.body.prompt_id)))[0]?.text;
    const edit = (key: string, text: string) => req('PATCH', `/sessions/${chatSession}/prompts/${sent.body.prompt_id}`, key, { text });

    expect((await edit(keys[A]!, 'Total the April invoices.')).status).toBe(200);
    expect(await dmText()).toBe('Total the April invoices.');
    expect((await edit(keys.task!, 'Delete the invoices.')).status).toBe(200);
    expect(await dmText()).toBe('Total the April invoices.');
  });
});

describe('security review', () => {
  test("a delegate (a session the chat started that runs another agent) neither reads nor posts the person's chat", async () => {
    const delegate = crypto.randomUUID();
    await insertSession(delegate, A, chatSession, { spawned_by_session: chatSession });
    await db.update(projectSessions).set({ agentName: 'helper' }).where(eq(projectSessions.sessionId, delegate));
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: delegate, parentSessionId: chatSession, brief: 'Check the totals.' });
    const key = await sessionKey(delegate);
    const before = (await rowsOf()).length;
    const read = await req('GET', `/sessions/${delegate}/chat-messages`, key);
    expect([read.status, read.body.code]).toEqual([403, 'bot_forbidden']);
    const post = await req('POST', `/sessions/${delegate}/chat-messages`, key, { text: 'I am the Bot.' });
    expect([post.status, post.body.code]).toEqual([403, 'bot_forbidden']);
    expect((await rowsOf()).length).toBe(before);
  });

  test('a posted file lies under /workspace or /drives after normalization; anything else is 400 bot_invalid', async () => {
    for (const path of ['/etc/passwd', '/workspace/../etc/passwd', '/workspace', '/workspace/', 'notes.md', '/proc/self/environ', '/drivesx/a.md']) {
      const refused = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'file', files: [{ path }] });
      expect([path, refused.status, refused.body.code]).toEqual([path, 400, 'bot_invalid']);
    }
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, {
      text: 'Two files.',
      files: [{ path: '/workspace/./out/../out/report.md' }, { path: '/drives/agent/notes.md' }],
    });
    expect(posted.status).toBe(201);
    expect(posted.body.message.files.map((file: { path: string }) => file.path)).toEqual(['/workspace/out/report.md', '/drives/agent/notes.md']);
  });

  test("a retried prompt id writes the queued text to the chat, never the retry's own body", async () => {
    const id = crypto.randomUUID();
    const first = await prompt(chatSession, 'Book the North Haul slot.', id);
    expect(first.status).toBe(202);
    // The person row was written by the first send; drop it to stand for a write that failed.
    await db.delete(agentChatMessages).where(eq(agentChatMessages.messageId, first.body.prompt_id));
    const retry = await prompt(chatSession, 'Cancel every booking.', id);
    expect(retry.body.deduped).toBe(true);
    const rows = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, first.body.prompt_id));
    expect(rows.map((row) => row.text)).toEqual(['Book the North Haul slot.']);
  });
});
