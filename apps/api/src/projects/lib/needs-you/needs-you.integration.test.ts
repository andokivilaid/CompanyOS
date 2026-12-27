/**
 * Integration test (real PostgreSQL): Needs you attribution and the goal store.
 *
 * Attribution reads every session of a response in one recursive query: the
 * asking session and its spawn ancestors (`metadata.spawned_by_session`), each with the v1 Bot
 * chat it belongs to (`agent_chat_runs` or `agent_chats.current_session_id`).
 * The goal store lists a goal that waits on the caller only to its creator,
 * and lists the creator's answer under resolved today.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connectorCalls, projectAccessRequests, projectGoalEvents, projectGoals, projectSessions, reviewItems, schema, sessionPendingQuestions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { removeSeeded, seedProject, seedSession, type SeededProject } from '../../../__tests__/helpers/integration-fixtures';
import { ATTRIBUTION_MAX_DEPTH, attributeChains, loadSessionChains, rosterOf } from './attribution';
import type { NeedsYouCaller } from './stores';
import { openAskSessionsPage, readOpenGoals, readOpenJoinRequests, readOpenReview, readResolvedAsks, readResolvedGoals, readResolvedReview } from './stores';
import { surfaceSessionIdOf, surfaceSessionIds } from '../session-asks';
import type { ProjectReadView } from '../project-read-view';

const { agentChatRuns, agentChats } = schema;

const PERSON = crypto.randomUUID();
const OTHER = crypto.randomUUID();

let project: SeededProject;
let other: SeededProject;

const roster = rosterOf(
  { specs: [{ name: 'support', primary: true }, { name: 'viewer' }] as never, defaultAgent: 'support', builtinAgents: { my_kortix: true } as never },
  null,
);

/** A session; with `parent`, a child over the server-written spawn edge unless `spawned` is false (a client-set parent only). */
async function session(agentName: string, parent: string | null = null, target: SeededProject = project, spawned = true): Promise<string> {
  const id = await seedSession(target, PERSON);
  const metadata = parent && spawned ? { spawned_by_session: parent } : {};
  await db.update(projectSessions).set({ agentName, parentSessionId: parent, metadata }).where(eq(projectSessions.sessionId, id));
  return id;
}

/** The caller may use every Bot (`research` is the agent of a chat row below). */
const ALL: ReadonlySet<string> = new Set([...roster.primary, 'research']);

/** The full read view (a manager): no row filter. */
const FULL_VIEW = {
  full: true,
  where: () => undefined,
  allows: async () => true,
  refsWhere: () => undefined,
  refsVisible: async () => true,
} as unknown as ProjectReadView;

function caller(goalUserId: string | null): NeedsYouCaller {
  return {
    projectId: project.project_id,
    userId: goalUserId ?? PERSON,
    loaded: null as never,
    visibility: { callerSessionId: null, boundCredentialSessionId: null },
    boundSessionId: null,
    approvalCaller: () => Promise.reject(new Error('not read by the goal store')),
    reviewView: null,
    reviewAct: false,
    goalUserId,
  };
}

beforeAll(async () => {
  project = await seedProject('needs-you');
  other = await seedProject('needs-you-other');
});

afterAll(async () => {
  await removeSeeded([project, other]);
});

describe('requests to join the workspace', () => {
  test('wait on whoever manages members, and on nobody once decided', async () => {
    const ask = (email: string, status: 'pending' | 'approved', target = project) =>
      db
        .insert(projectAccessRequests)
        .values({ accountId: target.account_id, projectId: target.project_id, requesterUserId: crypto.randomUUID(), requesterEmail: email, message: 'I run the shop', status })
        .returning({ id: projectAccessRequests.requestId });
    const [open] = await ask('sam@example.com', 'pending');
    await ask('done@example.com', 'approved');
    await ask('elsewhere@example.com', 'pending', other);
    const manager = { ...caller(null), mayManageMembers: true };
    const items = await readOpenJoinRequests(manager);
    expect(items).toEqual([
      expect.objectContaining({
        id: `join:${open!.id}`,
        kind: 'join',
        title: 'sam@example.com asks to join',
        detail: 'I run the shop',
        session_id: null,
        href: `/review?id=${encodeURIComponent(`join:${open!.id}`)}`,
      }),
    ]);
    expect(await readOpenJoinRequests(caller(null))).toEqual([]);
    expect(await readOpenJoinRequests({ ...manager, boundSessionId: crypto.randomUUID() })).toEqual([]);
  });
});

describe('attribution: one recursive read for the batch', () => {
  test('a helper worker keeps its agent and rolls up to the primary ancestor', async () => {
    const root = await session('support');
    const mid = await session('viewer', root);
    const worker = await session('viewer', mid);
    const nodes = await loadSessionChains(project.project_id, [worker]);
    expect(nodes.map((n) => [n.sessionId, n.depth])).toEqual(expect.arrayContaining([[worker, 0], [mid, 1], [root, 2]]));
    expect(attributeChains(nodes, roster, ALL).get(worker)).toEqual({ agentName: 'viewer', botId: 'support' });
  });

  test('a v1 chat run and a chat session belong to the chat agent', async () => {
    const chatSession = await session('viewer');
    const child = await session('viewer', chatSession);
    const runOnly = await session('viewer');
    const [chat] = await db
      .insert(agentChats)
      .values({ projectId: project.project_id, agentName: 'research', userId: PERSON, currentSessionId: chatSession })
      .returning({ chatId: agentChats.chatId });
    await db.insert(agentChatRuns).values({ chatId: chat!.chatId, sessionId: runOnly, trigger: 'child' });
    const out = attributeChains(await loadSessionChains(project.project_id, [child, runOnly, chatSession]), roster, ALL);
    expect(out.get(chatSession)).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research' });
    expect(out.get(child)).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research' });
    expect(out.get(runOnly)).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research' });
    // Read as the chat's person, the chain names the current DM session; read as another person, it does not.
    const mine = attributeChains(await loadSessionChains(project.project_id, [child, runOnly], PERSON), roster, ALL);
    expect(mine.get(child)).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research', chatSession: chatSession });
    expect(mine.get(runOnly)).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research' });
    const theirs = attributeChains(await loadSessionChains(project.project_id, [child], OTHER), roster, ALL);
    expect(theirs.get(child)).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research' });
  });

  test('the default sentinel and the legacy My Kortix slug resolve', async () => {
    const d = await session('default');
    const m = await session('meta');
    const out = attributeChains(await loadSessionChains(project.project_id, [d, m]), roster, ALL);
    expect(out.get(d)).toEqual({ agentName: 'support', botId: 'support' });
    expect(out.get(m)).toEqual({ agentName: 'mykortix', botId: 'mykortix' });
  });

  test('a parent cycle stops at the depth bound', async () => {
    const a = await session('viewer');
    const b = await session('viewer', a);
    await db.update(projectSessions).set({ parentSessionId: b, metadata: { spawned_by_session: b } }).where(eq(projectSessions.sessionId, a));
    const nodes = await loadSessionChains(project.project_id, [a]);
    expect(Math.max(...nodes.map((n) => n.depth))).toBe(ATTRIBUTION_MAX_DEPTH);
    expect(attributeChains(nodes, roster, ALL).get(a)).toEqual({ agentName: 'viewer', botId: null });
  });

  test('a client-set parent with no spawn edge is not followed: no ancestor Bot is named', async () => {
    const root = await session('support');
    const child = await session('viewer', root, project, false);
    const nodes = await loadSessionChains(project.project_id, [child]);
    expect(nodes.map((n) => n.sessionId)).toEqual([child]);
    expect(attributeChains(nodes, roster, ALL).get(child)).toEqual({ agentName: 'viewer', botId: null });
  });

  test("another project's session is not read", async () => {
    const foreign = await session('support', null, other);
    expect(await loadSessionChains(project.project_id, [foreign])).toEqual([]);
  });
});

describe('goal store', () => {
  let ownerSessionId: string;
  let waitingGoal: string;
  let answeredGoal: string;

  beforeAll(async () => {
    ownerSessionId = await session('support');
    const base = (title: string, slug: string) => ({
      goalId: crypto.randomUUID(),
      accountId: project.account_id,
      projectId: project.project_id,
      title,
      createdByUserId: PERSON,
      driveId: crypto.randomUUID(),
      folder: `/Users/p/Goals/${slug}`,
      boxFolder: `/drives/me/Goals/${slug}`,
      slug,
      ownerSessionId,
    });
    const waiting = { ...base('Ship the weekly report', 'weekly'), state: 'waiting_on_user' as const, waitingOn: 'Which week?' };
    const paused = { ...base('Paused goal', 'paused'), state: 'waiting_on_user' as const, pausedAt: new Date() };
    const answered = { ...base('Clean the backlog', 'backlog'), state: 'active' as const };
    await db.insert(projectGoals).values([waiting, paused, answered]);
    waitingGoal = waiting.goalId;
    answeredGoal = answered.goalId;
    const at = new Date();
    await db.insert(projectGoalEvents).values([
      { goalId: waiting.goalId, projectId: project.project_id, kind: 'waiting', actorKind: 'session', fromState: 'active', toState: 'waiting_on_user', at: new Date(at.getTime() - 60_000) },
      { goalId: answered.goalId, projectId: project.project_id, kind: 'waiting', actorKind: 'session', fromState: 'active', toState: 'waiting_on_user', at: new Date(at.getTime() - 120_000) },
      { goalId: answered.goalId, projectId: project.project_id, kind: 'answered', actorKind: 'user', actorId: PERSON, fromState: 'waiting_on_user', toState: 'active', message: 'Last week', at },
    ]);
  });

  test('a waiting goal is listed to its creator only, a paused one to nobody', async () => {
    const mine = await readOpenGoals(caller(PERSON));
    expect(mine.map((i) => i.id)).toEqual([`goal:${waitingGoal}`]);
    expect(mine[0]).toMatchObject({ kind: 'goal', title: 'Ship the weekly report', detail: 'Which week?', session_id: ownerSessionId, href: `/goals/${waitingGoal}`, resolved_at: null });
    expect(await readOpenGoals(caller(OTHER))).toEqual([]);
    expect(await readOpenGoals(caller(null))).toEqual([]);
  });

  test("the creator's answer is resolved today; before the start of the day it is not", async () => {
    const today = await readResolvedGoals(caller(PERSON), new Date(Date.now() - 3_600_000));
    expect(today.map((i) => i.id)).toEqual([`goal:${answeredGoal}`]);
    expect(today[0]?.resolved_at).not.toBeNull();
    expect(today[0]?.detail).toBe('Last week');
    expect(await readResolvedGoals(caller(PERSON), new Date(Date.now() + 3_600_000))).toEqual([]);
    expect(await readResolvedGoals(caller(OTHER), new Date(0))).toEqual([]);
  });
});

describe('review store', () => {
  let open: string;
  let done: string;

  beforeAll(async () => {
    const origin = await session('support');
    const rows = await db
      .insert(reviewItems)
      .values([
        { accountId: project.account_id, projectId: project.project_id, originSessionId: origin, kind: 'output', status: 'needs_you', title: 'Read the draft', summary: 'Two pages', createdBy: PERSON },
        { accountId: project.account_id, projectId: project.project_id, originSessionId: origin, kind: 'decision', status: 'approved', title: 'Pick a vendor', actedAt: new Date(), actedBy: PERSON, createdBy: PERSON },
      ])
      .returning({ id: reviewItems.reviewItemId });
    open = rows[0]!.id;
    done = rows[1]!.id;
  });

  test('the needs_you segment lists open native items to a caller who may act', async () => {
    const reviewer: NeedsYouCaller = {
      ...caller(null), reviewView: FULL_VIEW, reviewAct: true,
      approvalCaller: async () => ({
        callerUserId: PERSON, callerAuthType: 'supabase', callerSessionId: null,
        callerCredentialKind: 'jwt', isManager: false,
      }),
    };
    const items = await readOpenReview(reviewer);
    expect(items.map((i) => i.id)).toEqual([`review:${open}`]);
    expect(items[0]).toMatchObject({ kind: 'review', title: 'Read the draft', detail: 'Two pages', href: `/review?id=${open}` });
    expect(await readOpenReview({ ...reviewer, reviewAct: false })).toEqual([]);
    expect(await readOpenReview({ ...reviewer, reviewView: null })).toEqual([]);
  });

  test('the feed includes pending items past the first Review page', async () => {
    const reviewer: NeedsYouCaller = {
      ...caller(null), reviewView: FULL_VIEW, reviewAct: true,
      approvalCaller: async () => ({
        callerUserId: PERSON, callerAuthType: 'supabase', callerSessionId: null,
        callerCredentialKind: 'jwt', isManager: false,
      }),
    };
    await db.insert(reviewItems).values(Array.from({ length: 201 }, (_, index) => ({
      accountId: project.account_id, projectId: project.project_id, kind: 'output' as const,
      status: 'needs_you' as const, title: `Draft ${index}`, createdBy: PERSON,
    })));
    const items = await readOpenReview(reviewer);
    expect(items).toHaveLength(202);
    expect(items.some(item => item.id === `review:${open}`)).toBe(true);
  });

  test('an item acted on today is resolved today; change requests and calls read without error', async () => {
    const reviewer = { ...caller(null), reviewView: FULL_VIEW, reviewAct: true };
    const items = await readResolvedReview(reviewer, new Date(Date.now() - 3_600_000));
    expect(items.map((i) => i.id)).toEqual([`review:${done}`]);
    expect(items[0]?.resolved_at).not.toBeNull();
    expect(await readResolvedReview(reviewer, new Date(Date.now() + 3_600_000))).toEqual([]);
  });

  test('the resolved asks read runs and finds nothing in an empty project', async () => {
    expect(await readResolvedAsks(caller(null), new Date(0))).toEqual([]);
  });
});

describe('open ask sessions: one read per page', () => {
  test('surfaces resolve in one read as surfaceSessionIdOf walks them', async () => {
    const root = await session('support');
    const mid = await session('viewer', root);
    const worker = await session('viewer', mid);
    const orphan = await session('viewer');
    const gone = crypto.randomUUID();
    await db.update(projectSessions).set({ parentSessionId: gone }).where(eq(projectSessions.sessionId, orphan));
    const a = await session('viewer');
    const b = await session('viewer', a);
    await db.update(projectSessions).set({ parentSessionId: b }).where(eq(projectSessions.sessionId, a));
    const ids = [worker, root, orphan, a];
    const surfaces = await surfaceSessionIds(ids);
    for (const id of ids) expect(surfaces.get(id)).toBe(await surfaceSessionIdOf(id));
    expect(surfaces.get(worker)).toBe(root);
    expect(surfaces.get(orphan)).toBe(gone);
  });

  test('a page lists question and connector call sessions, newest first, with their surfaces', async () => {
    const root = await session('support');
    const worker = await session('viewer', root);
    const asker = await session('viewer');
    await db.insert(sessionPendingQuestions).values({
      accountId: project.account_id,
      projectId: project.project_id,
      sessionId: asker,
      surfaceSessionId: root,
      requestId: 'que_page',
      questions: [],
      askedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await db.insert(connectorCalls).values({ accountId: project.account_id, projectId: project.project_id, sessionId: worker, actionPath: 'gmail.send', status: 'pending_approval' });
    const page = await openAskSessionsPage(project.project_id, 0);
    expect(page).toEqual([
      { session_id: worker, surface_session_id: root, kind: 'approval' },
      { session_id: asker, surface_session_id: root },
    ]);
    expect(await openAskSessionsPage(project.project_id, 2)).toEqual([]);
  });

  test('a page keeps an approval and a question of one session apart, so each takes its own rule', async () => {
    const root = await session('support');
    const worker = await session('viewer', root);
    await db.insert(sessionPendingQuestions).values({
      accountId: project.account_id,
      projectId: project.project_id,
      sessionId: worker,
      surfaceSessionId: root,
      requestId: 'que_kinds',
      questions: [],
      askedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await db.insert(connectorCalls).values({ accountId: project.account_id, projectId: project.project_id, sessionId: worker, actionPath: 'gmail.send', status: 'pending_approval' });
    const page = await openAskSessionsPage(project.project_id, 0);
    expect(page.filter((row) => row.session_id === worker)).toEqual([
      { session_id: worker, surface_session_id: root, kind: 'approval' },
      { session_id: worker, surface_session_id: root },
    ]);
  });
});
