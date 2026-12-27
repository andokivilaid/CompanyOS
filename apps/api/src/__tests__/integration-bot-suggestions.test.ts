/**
 * Integration test (real local DB, real routes, real git): Bot task
 * suggestions (flag `kortix_v2_ux`, projects/lib/agent-bots/suggestions.ts and
 * the suggestion rules of tasks.ts).
 *
 * People: OWNER (account owner), A (a member with a grant on `ledger`, a chat
 * with it and one task the Bot started), B (a member with a grant and a chat).
 *
 * - Record (`POST …/sessions/:id/chat-suggestions`): the chat session and a
 *   task session of the chat, with their own token. A retry with the same id,
 *   and a title the chat already holds as an open task, return that task and
 *   write nothing. Another caller is `403`, a session of no chat `404`, an id
 *   of another chat `409 bot_task_exists`, a full list `409
 *   bot_suggestion_limit`, also under concurrent posts.
 * - List: `view=suggested` lists them; every view carries `counts.suggested`;
 *   `open` does not list them.
 * - PATCH: `started` starts the suggestion in a child session of the chat
 *   session (session create faked) with one hidden note; a create that fails
 *   leaves it a suggestion; `archived` dismisses it; `done` is `400`; a
 *   session token and another person are refused.
 * - Request (`POST /bots/:botId/suggestions`): one hidden message per chat
 *   session and minute; a full list queues nothing; a person only.
 * - Flag off: `403 feature_disabled`.
 *
 * Stubbed: session creates (the real ones need a model and a sandbox) and the
 * drain kick of a queued message (it would deliver to a box).
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as realDrain from '../projects/session-lifecycle/drain';

mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));

const { BOT_TASK_LIMITS } = await import('@kortix/api-contract');
const { BOT_HANDOFF_OPEN } = await import('@kortix/shared');
const { accountMembers, accounts, projectMembers, projectSessions, projects, sessionLifecycleCommands, sessionSandboxes } = await import('@kortix/db');
const { agentChatTasks, agentChats } = await import('@kortix/db/schema');
const { and, eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { actorForUser } = await import('../iam/actor');
const { ensureAgentChat } = await import('../projects/lib/agent-bots/chat');
const { grantBotToPerson } = await import('../projects/lib/agent-bots/grants');
const { recordAgentChatChildRun } = await import('../projects/lib/agent-bots/runs');
const { requestBotSuggestions, suggestionsRequestKey } = await import('../projects/lib/agent-bots/suggestions');
const { taskSessionKey, updateBotTask } = await import('../projects/lib/agent-bots/tasks');
const { AgentBotPassthroughError } = await import('../projects/lib/agent-bots/types');
const { createAccountToken } = await import('../repositories/account-tokens');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
import type { AgentChatDeps } from '../projects/lib/agent-bots/chat';
import type { BotTaskDeps } from '../projects/lib/agent-bots/tasks';
import type { BotActor } from '../projects/lib/agent-bots/types';
import type { LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: ledger
project:
  name: bot-suggestions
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
let botTaskId = '';
let plainSession = '';
let otherChatId = '';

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

/**
 * The chat create, faked: one session per idempotency key. It writes no prompt stamp, so the first
 * open through the real stamp keeps the session and stamps it: the chat session stays the same
 * for the whole file.
 */
const chatByKey = new Map<string, string>();
const chatDeps: AgentChatDeps = {
  createSession: (async (command: { idempotencyKey?: string | null; userId: string }) => {
    let sessionId = chatByKey.get(command.idempotencyKey!);
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      chatByKey.set(command.idempotencyKey!, sessionId);
      await insertSession(sessionId, command.userId, null);
    }
    return { row: { sessionId } };
  }) as unknown as NonNullable<AgentChatDeps['createSession']>,
  stopSession: (async () => ({ status: 200 })) as never,
  holdsLiveTurn: async () => false,
};

/** The task session create, faked as session create does it: the child row, then the child run linked to the task. */
interface TaskCreate {
  key: string;
  prompt: string;
  name: string;
  caller: string;
  taskId: string;
}
const taskByKey = new Map<string, string>();
const taskCreates: TaskCreate[] = [];
const taskDeps: BotTaskDeps = {
  chat: chatDeps,
  createSession: (async (command: { idempotencyKey?: string | null; userId: string; callerSessionId?: string | null; botTaskId?: string | null; body: Record<string, unknown> }) => {
    const key = command.idempotencyKey!;
    taskCreates.push({ key, prompt: String(command.body.initial_prompt ?? ''), name: String(command.body.name ?? ''), caller: command.callerSessionId ?? '', taskId: command.botTaskId ?? '' });
    let sessionId = taskByKey.get(key);
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      taskByKey.set(key, sessionId);
      await insertSession(sessionId, command.userId, command.callerSessionId ?? null, { notify_parent: true, spawned_by_session: command.callerSessionId });
      await recordAgentChatChildRun({
        projectMetadata: FLAGS,
        sessionId,
        parentSessionId: command.callerSessionId!,
        brief: String(command.body.initial_prompt ?? ''),
        notifyParent: true,
        botTaskId: command.botTaskId ?? null,
      });
    }
    return { row: { sessionId } };
  }) as never,
};

/** A session's own token, as its box holds it: the token is active while the session's box is. */
async function sessionKey(sessionId: string) {
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active', config: {}, metadata: {} });
  return (await createAccountToken({ accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId, name: 'bot-suggestions-session' })).secretKey;
}

const projectRow = async () => (await db.select().from(projects).where(eq(projects.projectId, PROJECT)))[0]!;
const actorOf = (userId: string): BotActor => ({ userId, iam: actorForUser(userId, ACCOUNT), mayWriteAgents: false, sessionId: null, sessionBound: false });
const rowOf = async (taskId: string) => (await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, taskId)))[0];
const suggestionRows = async () => db.select().from(agentChatTasks).where(and(eq(agentChatTasks.chatId, chatId), eq(agentChatTasks.state, 'suggested')));
const commandsOf = async (idempotencyKey: string) => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, idempotencyKey));
/** The chat session of A's chat now. */
const currentChatSession = async () => (await db.select().from(agentChats).where(eq(agentChats.chatId, chatId)))[0]!.currentSessionId!;
const suggest = (sessionId: string, key: string, body: Record<string, unknown>) => req('POST', `/sessions/${sessionId}/chat-suggestions`, key, body);

beforeAll(async () => {
  upstream = createLocalGitUpstream('bot-suggestions', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-suggestions-test' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'bot-suggestions', repoUrl: upstream.repoUrl, metadata: FLAGS },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'bot-suggestions-off', repoUrl: upstream.repoUrl, metadata: {} },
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
    keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'bot-suggestions-test', agentGrant: null as any })).secretKey;
  }

  // A's chat with ledger, a task the Bot started in it, a session that is no part of a chat, and B's chat.
  const project = await projectRow();
  chatSession = (await ensureAgentChat(project, A, { slug: 'ledger', name: 'Ledger', version: 'v-test' }, chatDeps)).session_id!;
  chatId = (await db.select().from(agentChats).where(eq(agentChats.currentSessionId, chatSession)))[0]!.chatId;
  taskSession = crypto.randomUUID();
  await insertSession(taskSession, A, chatSession, { notify_parent: true, spawned_by_session: chatSession });
  await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: taskSession, parentSessionId: chatSession, brief: 'Total the invoices.', notifyParent: true });
  botTaskId = (await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, taskSession)))[0]!.taskId;
  plainSession = crypto.randomUUID();
  await insertSession(plainSession, A, null);
  const otherSession = (await ensureAgentChat(project, B, { slug: 'ledger', name: 'Ledger', version: 'v-test' }, chatDeps)).session_id!;
  otherChatId = (await db.select().from(agentChats).where(eq(agentChats.currentSessionId, otherSession)))[0]!.chatId;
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

const FIRST = crypto.randomUUID();
const SECOND = crypto.randomUUID();

describe('the agent records a suggestion', () => {
  test('the chat session records one with its own token: a task with no session, state suggested', async () => {
    const res = await suggest(chatSession, keys.chat!, { suggestion_id: FIRST, title: '  Review pull request 12  ', brief: ' Read the diff and post review comments. ' });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    expect(res.body.task).toMatchObject({
      kind: 'task',
      task_id: FIRST,
      bot_id: 'ledger',
      title: 'Review pull request 12',
      brief: 'Read the diff and post review comments.',
      state: 'suggested',
      origin: 'suggestion',
      status: 'suggested',
      session_id: null,
      run_id: null,
      started_at: null,
    });
    expect(await rowOf(FIRST)).toMatchObject({ chatId, state: 'suggested', origin: 'suggestion', sessionId: null, createdBySessionId: chatSession });
  });

  test('a retry with the same id returns the same suggestion: no second row', async () => {
    const res = await suggest(chatSession, keys.chat!, { suggestion_id: FIRST, title: 'Another title' });
    expect([res.status, res.body.created, res.body.task.task_id, res.body.task.title]).toEqual([200, false, FIRST, 'Review pull request 12']);
    expect(await suggestionRows()).toHaveLength(1);
  });

  test('a title the chat already holds, in another spelling, returns that task', async () => {
    const res = await suggest(chatSession, keys.chat!, { suggestion_id: crypto.randomUUID(), title: 'review Pull-Request #12.' });
    expect([res.status, res.body.created, res.body.task.task_id]).toEqual([200, false, FIRST]);
    // An open task the Bot is already working on is no new suggestion.
    const working = await suggest(chatSession, keys.chat!, { suggestion_id: crypto.randomUUID(), title: 'total the invoices' });
    expect([working.status, working.body.created, working.body.task.task_id, working.body.task.state]).toEqual([200, false, botTaskId, 'started']);
    expect(await suggestionRows()).toHaveLength(1);
  });

  test('a task session of the chat records one too', async () => {
    const res = await suggest(taskSession, keys.task!, { suggestion_id: SECOND, title: 'Send the overdue reminders' });
    expect([res.status, res.body.created]).toEqual([201, true]);
    expect(res.body.task).toMatchObject({ task_id: SECOND, brief: '', status: 'suggested' });
    expect(await rowOf(SECOND)).toMatchObject({ chatId, createdBySessionId: taskSession });
  });

  test('only the session itself: a person and another session are 403, a session of no chat 404', async () => {
    const body = { suggestion_id: crypto.randomUUID(), title: 'Close the stale tickets' };
    const person = await suggest(chatSession, keys[A]!, body);
    expect([person.status, person.body.code]).toEqual([403, 'bot_forbidden']);
    const other = await suggest(chatSession, keys.task!, body);
    expect([other.status, other.body.code]).toEqual([403, 'bot_forbidden']);
    const plain = await suggest(plainSession, keys.plain!, body);
    expect([plain.status, plain.body.code]).toEqual([404, 'bot_not_found']);
    expect(await rowOf(body.suggestion_id)).toBeUndefined();
  });

  test('bad input is 400 bot_invalid', async () => {
    for (const body of [{ suggestion_id: crypto.randomUUID(), title: '   ' }, { suggestion_id: 'not-a-uuid', title: 'Close the stale tickets' }, { title: 'Close the stale tickets' }, { suggestion_id: crypto.randomUUID(), title: 'x'.repeat(BOT_TASK_LIMITS.title_chars + 1) }]) {
      const res = await suggest(chatSession, keys.chat!, body);
      expect([res.status, res.body.code]).toEqual([400, 'bot_invalid']);
    }
    expect(await suggestionRows()).toHaveLength(2);
  });

  test("an id that names a task of another person's chat is 409 bot_task_exists", async () => {
    const theirs = crypto.randomUUID();
    await db.insert(agentChatTasks).values({ taskId: theirs, chatId: otherChatId, title: 'Their task', state: 'suggested', origin: 'suggestion' });
    const res = await suggest(chatSession, keys.chat!, { suggestion_id: theirs, title: 'Close the stale tickets' });
    expect([res.status, res.body.code]).toEqual([409, 'bot_task_exists']);
    expect((await rowOf(theirs))!.chatId).toBe(otherChatId);
  });
});

describe('the person reads the suggestions', () => {
  test('view=suggested lists them, newest first; every view counts them; open does not list them', async () => {
    const res = await req('GET', '/bot-tasks?view=suggested', keys[A]!);
    expect(res.status).toBe(200);
    expect(res.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([SECOND, FIRST]);
    expect(res.body.tasks.every((task: { status: string; session_id: unknown }) => task.status === 'suggested' && task.session_id === null)).toBe(true);
    expect(res.body.counts).toEqual({ needs_you: 0, ready: 0, working: 1, scheduled: 0, suggested: 2 });
    const open = await req('GET', '/bot-tasks', keys[A]!);
    expect(open.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([botTaskId]);
    expect(open.body.counts.suggested).toBe(2);
    expect((await req('GET', '/bot-tasks?view=done', keys[A]!)).body.counts.suggested).toBe(2);
    expect((await req('GET', '/bot-tasks?view=suggested&bot=other', keys[A]!)).body).toEqual({ tasks: [], counts: { needs_you: 0, ready: 0, working: 0, scheduled: 0, suggested: 0 } });
  });

  test("one suggestion reads as a task with no report; another person's is 404 and not listed", async () => {
    const detail = await req('GET', `/bot-tasks/${FIRST}`, keys[A]!);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ task_id: FIRST, status: 'suggested', report: null, outputs: [], reminders: [], open_ask_ids: [] });
    const theirs = await req('GET', `/bot-tasks/${FIRST}`, keys[B]!);
    expect([theirs.status, theirs.body.code]).toEqual([404, 'bot_task_not_found']);
    // B's chat holds the one row the 409 test wrote, and none of A's.
    const listed = await req('GET', '/bot-tasks?view=suggested', keys[B]!);
    expect(listed.body.tasks.map((task: { title: string }) => task.title)).toEqual(['Their task']);
    expect(listed.body.counts.suggested).toBe(1);
  });
});

describe('the person starts or dismisses a suggestion', () => {
  test('done is 400 on a suggestion; a session token and another person are refused; the row stays', async () => {
    const done = await req('PATCH', `/bot-tasks/${FIRST}`, keys[A]!, { state: 'done' });
    expect([done.status, done.body.code]).toEqual([400, 'bot_invalid']);
    // The route is for people: an agent's token is refused before the handler.
    const bySession = await req('PATCH', `/bot-tasks/${FIRST}`, keys.chat!, { state: 'started' });
    expect([bySession.status, bySession.body.code]).toEqual([403, 'operation_not_for_agents']);
    const byOther = await req('PATCH', `/bot-tasks/${FIRST}`, keys[B]!, { state: 'archived' });
    expect([byOther.status, byOther.body.code]).toEqual([404, 'bot_task_not_found']);
    // The service refuses a start that is not a person's own credential.
    const notPerson = await updateBotTask(await projectRow(), actorOf(A), FIRST, { state: 'started' }, { deps: taskDeps }).catch((e: unknown) => e);
    expect(notPerson).toMatchObject({ status: 403, code: 'bot_forbidden' });
    expect(await rowOf(FIRST)).toMatchObject({ state: 'suggested', sessionId: null, startedAt: null });
    expect(taskCreates).toHaveLength(0);
  });

  test('a rename keeps it a suggestion', async () => {
    const res = await req('PATCH', `/bot-tasks/${FIRST}`, keys[A]!, { title: 'Review pull request 12 today' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'Review pull request 12 today', state: 'suggested', status: 'suggested' });
  });

  test('a session create refusal passes through and it stays a suggestion', async () => {
    const refused: BotTaskDeps = {
      chat: chatDeps,
      createSession: (async () => ({ error: { status: 429, body: { error: 'slow down', code: 'RATE_LIMITED' } } })) as never,
    };
    const error = await updateBotTask(await projectRow(), actorOf(A), FIRST, { state: 'started' }, { person: true, deps: refused }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentBotPassthroughError);
    expect((error as InstanceType<typeof AgentBotPassthroughError>).status).toBe(429);
    expect((error as InstanceType<typeof AgentBotPassthroughError>).body).toEqual({ error: 'slow down', code: 'RATE_LIMITED' });
    expect(await rowOf(FIRST)).toMatchObject({ state: 'suggested', sessionId: null, startedAt: null, archivedAt: null });
  });

  test('a session create that throws leaves it a suggestion too', async () => {
    const broken: BotTaskDeps = {
      chat: chatDeps,
      createSession: (async () => {
        throw new Error('create failed');
      }) as never,
    };
    const error = await updateBotTask(await projectRow(), actorOf(A), FIRST, { state: 'started' }, { person: true, deps: broken }).catch((e: unknown) => e);
    expect((error as Error).message).toBe('create failed');
    expect(await rowOf(FIRST)).toMatchObject({ state: 'suggested', sessionId: null, startedAt: null });
    expect((await req('GET', '/bot-tasks?view=suggested', keys[A]!)).body.counts.suggested).toBe(2);
  });

  test('started starts it in a child session of the chat session, with one hidden note; it leaves the suggestions', async () => {
    const before = Date.now();
    const task = await updateBotTask(await projectRow(), actorOf(A), FIRST, { state: 'started' }, { person: true, deps: taskDeps });
    const nowChatSession = await currentChatSession();
    expect(nowChatSession).toBe(chatSession);
    expect(task).toMatchObject({ task_id: FIRST, state: 'started', origin: 'suggestion', status: 'working', title: 'Review pull request 12 today' });
    expect(task.session_id).toBeTruthy();
    expect(new Date(task.started_at!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    // One session create: keyed by the chat and the task, a child of the chat session, prompted with the title and the brief.
    expect(taskCreates).toEqual([
      {
        key: taskSessionKey(chatId, FIRST),
        prompt: 'Review pull request 12 today\n\nRead the diff and post review comments.',
        name: 'Review pull request 12 today',
        caller: nowChatSession,
        taskId: FIRST,
      },
    ]);
    const row = await rowOf(FIRST);
    expect(row).toMatchObject({ state: 'started', origin: 'suggestion', sessionId: task.session_id, archivedAt: null });
    expect(row!.runId).toBeTruthy();
    const notes = await commandsOf(`agent-task-note:${nowChatSession}:${FIRST}`);
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0]!.payload)).toContain('The person started your suggestion');
    // It is an open task now, and no suggestion.
    const open = await req('GET', '/bot-tasks', keys[A]!);
    expect(open.body.tasks.map((entry: { task_id: string }) => entry.task_id).sort()).toEqual([FIRST, botTaskId].sort());
    expect(open.body.counts).toMatchObject({ working: 2, suggested: 1 });
    expect((await req('GET', '/bot-tasks?view=suggested', keys[A]!)).body.tasks.map((entry: { task_id: string }) => entry.task_id)).toEqual([SECOND]);
  });

  test('a second start of a started suggestion makes no second session; done then closes it as any task', async () => {
    const again = await updateBotTask(await projectRow(), actorOf(A), FIRST, { state: 'started' }, { person: true, deps: taskDeps });
    expect(again.state).toBe('started');
    expect(taskCreates).toHaveLength(1);
    const done = await req('PATCH', `/bot-tasks/${FIRST}`, keys[A]!, { state: 'done' });
    expect([done.status, done.body.status]).toEqual([200, 'done']);
  });

  test('archived dismisses a suggestion: it leaves the list and the count', async () => {
    const res = await req('PATCH', `/bot-tasks/${SECOND}`, keys[A]!, { state: 'archived' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ task_id: SECOND, state: 'archived', status: 'archived', session_id: null });
    expect((await req('GET', '/bot-tasks?view=suggested', keys[A]!)).body).toMatchObject({ tasks: [], counts: { suggested: 0 } });
    // The same title is a new suggestion again: a dismissed one is no open task.
    const res2 = await suggest(taskSession, keys.task!, { suggestion_id: crypto.randomUUID(), title: 'Send the overdue reminders' });
    expect([res2.status, res2.body.created]).toEqual([201, true]);
    // A failed start of a dismissed suggestion leaves it dismissed.
    const refused: BotTaskDeps = { chat: chatDeps, createSession: (async () => ({ error: { status: 429, body: { code: 'RATE_LIMITED' } } })) as never };
    await updateBotTask(await projectRow(), actorOf(A), SECOND, { state: 'started' }, { person: true, deps: refused }).catch(() => {});
    const row = await rowOf(SECOND);
    expect(row).toMatchObject({ state: 'archived', sessionId: null, startedAt: null });
    expect(row!.archivedAt).toBeInstanceOf(Date);
  });

  test('suggested undoes a dismissal: the suggestion returns to the list and the count; a repeat changes nothing', async () => {
    const before = (await req('GET', '/bot-tasks?view=suggested', keys[A]!)).body.counts.suggested as number;
    // An agent's token and another person are refused, and the row stays dismissed.
    expect((await req('PATCH', `/bot-tasks/${SECOND}`, keys.chat!, { state: 'suggested' })).status).toBe(403);
    const byOther = await req('PATCH', `/bot-tasks/${SECOND}`, keys[B]!, { state: 'suggested' });
    expect([byOther.status, byOther.body.code]).toEqual([404, 'bot_task_not_found']);
    expect(await rowOf(SECOND)).toMatchObject({ state: 'archived' });

    const res = await req('PATCH', `/bot-tasks/${SECOND}`, keys[A]!, { state: 'suggested' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ task_id: SECOND, state: 'suggested', status: 'suggested', origin: 'suggestion', archived_at: null, session_id: null });
    expect(await rowOf(SECOND)).toMatchObject({ state: 'suggested', archivedAt: null, sessionId: null, startedAt: null });
    const list = (await req('GET', '/bot-tasks?view=suggested', keys[A]!)).body;
    expect(list.counts.suggested).toBe(before + 1);
    // The newest change is first.
    expect(list.tasks[0].task_id).toBe(SECOND);

    // A retried Undo answers the suggestion as it is.
    const again = await req('PATCH', `/bot-tasks/${SECOND}`, keys[A]!, { state: 'suggested' });
    expect([again.status, again.body.state]).toEqual([200, 'suggested']);
    expect((await req('GET', '/bot-tasks?view=suggested', keys[A]!)).body.counts.suggested).toBe(before + 1);
  });

  test('suggested is 400 bot_invalid for any other task: one that was started, and a task of another origin', async () => {
    // FIRST was started (it has a session) and is done.
    expect(await rowOf(FIRST)).toMatchObject({ state: 'done', origin: 'suggestion' });
    const done = await req('PATCH', `/bot-tasks/${FIRST}`, keys[A]!, { state: 'suggested' });
    expect([done.status, done.body.code]).toEqual([400, 'bot_invalid']);
    // Archived too: it has a session, so it is no dismissed suggestion.
    expect((await req('PATCH', `/bot-tasks/${FIRST}`, keys[A]!, { state: 'archived' })).status).toBe(200);
    const archived = await req('PATCH', `/bot-tasks/${FIRST}`, keys[A]!, { state: 'suggested' });
    expect([archived.status, archived.body.code]).toEqual([400, 'bot_invalid']);
    const first = await rowOf(FIRST);
    expect(first).toMatchObject({ state: 'archived' });
    expect(first!.sessionId).toBeTruthy();
    // A task the agent started from its chat.
    const before = await rowOf(botTaskId);
    const bot = await req('PATCH', `/bot-tasks/${botTaskId}`, keys[A]!, { state: 'suggested' });
    expect([bot.status, bot.body.code]).toEqual([400, 'bot_invalid']);
    expect(await rowOf(botTaskId)).toMatchObject({ state: before!.state, origin: before!.origin });
  });
});

describe('the list is capped', () => {
  test(`a chat holds at most ${BOT_TASK_LIMITS.suggestions_max} suggestions, also under concurrent posts`, async () => {
    const held = (await suggestionRows()).length;
    const room = BOT_TASK_LIMITS.suggestions_max - held;
    expect(room).toBeGreaterThan(0);
    const posts = await Promise.all(
      Array.from({ length: room + 3 }, (_, i) => suggest(chatSession, keys.chat!, { suggestion_id: crypto.randomUUID(), title: `Reconcile account ${i + 1}` })),
    );
    expect(posts.filter((res) => res.status === 201)).toHaveLength(room);
    const refused = posts.filter((res) => res.status !== 201);
    expect(refused).toHaveLength(3);
    expect(refused.every((res) => res.status === 409 && res.body.code === 'bot_suggestion_limit')).toBe(true);
    const rows = await suggestionRows();
    expect(rows).toHaveLength(BOT_TASK_LIMITS.suggestions_max);
    // Replay a persisted winner: launch order does not determine which posts fit.
    const winner = rows.find((row) => row.title.startsWith('Reconcile account '));
    if (!winner) throw new Error('No concurrent suggestion was persisted');
    const held2 = await suggest(chatSession, keys.chat!, { suggestion_id: crypto.randomUUID(), title: winner.title.toLowerCase() });
    expect([held2.status, held2.body.created, held2.body.task?.task_id]).toEqual([200, false, winner.taskId]);
    expect(await suggestionRows()).toHaveLength(BOT_TASK_LIMITS.suggestions_max);
  });

  test('Undo of a dismissal is 409 bot_suggestion_limit while the list is full: it stays dismissed', async () => {
    const [one] = await suggestionRows();
    expect((await req('PATCH', `/bot-tasks/${one!.taskId}`, keys[A]!, { state: 'archived' })).status).toBe(200);
    // The agent fills the free place.
    const filled = await suggest(chatSession, keys.chat!, { suggestion_id: crypto.randomUUID(), title: 'Archive the closed ledgers' });
    expect([filled.status, filled.body.created]).toEqual([201, true]);
    expect(await suggestionRows()).toHaveLength(BOT_TASK_LIMITS.suggestions_max);
    const res = await req('PATCH', `/bot-tasks/${one!.taskId}`, keys[A]!, { state: 'suggested' });
    expect([res.status, res.body.code]).toEqual([409, 'bot_suggestion_limit']);
    expect(await rowOf(one!.taskId)).toMatchObject({ state: 'archived' });
    expect(await suggestionRows()).toHaveLength(BOT_TASK_LIMITS.suggestions_max);
  });

  test('a full list queues no request: 409 bot_suggestion_limit', async () => {
    const now = new Date('2026-12-12T08:00:00.000Z');
    const error = await requestBotSuggestions(await projectRow(), actorOf(A), 'ledger', { chat: chatDeps }, now).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 409, code: 'bot_suggestion_limit' });
    expect(await commandsOf(suggestionsRequestKey(await currentChatSession(), now))).toHaveLength(0);
  });
});

describe('the person asks for suggestions', () => {
  test('one hidden message goes to the chat session; a repeat in the same minute queues nothing', async () => {
    // Room in the list again.
    await db.update(agentChatTasks).set({ state: 'archived', archivedAt: new Date() }).where(and(eq(agentChatTasks.chatId, chatId), eq(agentChatTasks.state, 'suggested')));
    const project = await projectRow();
    const now = new Date('2026-12-12T09:00:10.000Z');
    // The server could not read the agent's apps here: the request names none and is queued.
    expect(await requestBotSuggestions(project, actorOf(A), 'ledger', { chat: chatDeps, apps: async () => null }, now)).toEqual({ requested: true, apps: [] });
    const session = await currentChatSession();
    expect(session).toBe(chatSession);
    const key = suggestionsRequestKey(session, now);
    const queued = await commandsOf(key);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ sessionId: session, projectId: PROJECT, actorUserId: A });
    const payload = JSON.stringify(queued[0]!.payload);
    expect(payload).toContain(BOT_HANDOFF_OPEN);
    expect(payload).toContain('kortix board suggest');
    // The Bot answers it: it is no `noReply` note.
    expect((queued[0]!.payload as { noReply?: boolean }).noReply).not.toBe(true);
    expect(await requestBotSuggestions(project, actorOf(A), 'ledger', { chat: chatDeps, apps: async () => null }, new Date('2026-12-12T09:00:50.000Z'))).toEqual({ requested: true, apps: [] });
    expect(await commandsOf(key)).toHaveLength(1);
    // The next minute is a new request.
    const later = new Date('2026-12-12T09:01:05.000Z');
    await requestBotSuggestions(project, actorOf(A), 'ledger', { chat: chatDeps, apps: async () => null }, later);
    expect(await commandsOf(suggestionsRequestKey(session, later))).toHaveLength(1);
  });

  test('the request names the connected apps the agent holds, and answers with their names', async () => {
    const project = await projectRow();
    const now = new Date('2026-12-12T09:10:10.000Z');
    const apps = async (agentName: string) => (agentName === 'ledger' ? [{ slug: 'tracker', name: 'Synthetic Tracker' }] : []);
    expect(await requestBotSuggestions(project, actorOf(A), 'ledger', { chat: chatDeps, apps }, now)).toEqual({ requested: true, apps: ['Synthetic Tracker'] });
    const queued = await commandsOf(suggestionsRequestKey(await currentChatSession(), now));
    expect(queued).toHaveLength(1);
    expect(JSON.stringify(queued[0]!.payload)).toContain('Your connected apps: Synthetic Tracker (`tracker`).');
  });

  test('no connected app: nothing is queued, and the answer says so', async () => {
    const project = await projectRow();
    const now = new Date('2026-12-12T09:20:10.000Z');
    expect(await requestBotSuggestions(project, actorOf(A), 'ledger', { chat: chatDeps, apps: async () => [] }, now)).toEqual({ requested: false, apps: [] });
    expect(await commandsOf(suggestionsRequestKey(await currentChatSession(), now))).toHaveLength(0);
    // The route: the workspace of this suite has no connector, so the answer is 200 and nothing is queued.
    const res = await req('POST', '/bots/ledger/suggestions', keys[A]!);
    expect([res.status, res.body]).toEqual([200, { requested: false, apps: [] }]);
  });

  test('a person only: a session credential is 403 and queues nothing', async () => {
    // The route is for people: an agent's token is refused before the handler.
    const byRoute = await req('POST', '/bots/ledger/suggestions', keys.chat!);
    expect([byRoute.status, byRoute.body.code]).toEqual([403, 'operation_not_for_agents']);
    const bound: BotActor = { ...actorOf(A), sessionId: chatSession, sessionBound: true };
    expect(await requestBotSuggestions(await projectRow(), bound, 'ledger', { chat: chatDeps }).catch((e: unknown) => e)).toMatchObject({ status: 403, code: 'bot_forbidden' });
  });

  test('an agent that does not exist is 404 bot_not_found', async () => {
    const res = await req('POST', '/bots/nope/suggestions', keys[A]!);
    expect([res.status, res.body.code]).toEqual([404, 'bot_not_found']);
  });
});

describe('flag off', () => {
  test('both routes are 403 feature_disabled', async () => {
    const record = await req('POST', `/sessions/${chatSession}/chat-suggestions`, keys[A]!, { suggestion_id: crypto.randomUUID(), title: 'Close the stale tickets' }, FLAG_OFF_PROJECT);
    expect([record.status, record.body.code]).toEqual([403, 'feature_disabled']);
    const ask = await req('POST', '/bots/ledger/suggestions', keys[A]!, undefined, FLAG_OFF_PROJECT);
    expect([ask.status, ask.body.code]).toEqual([403, 'feature_disabled']);
    expect((await req('GET', '/bot-tasks?view=suggested', keys[A]!, undefined, FLAG_OFF_PROJECT)).status).toBe(403);
  });
});
