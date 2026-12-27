/**
 * Integration test (real local PostgreSQL): the session ask ledger
 * (projects/lib/session-asks.ts, pending-permissions.ts, pending-questions.ts).
 *
 * An ask never holds its session: the runtime parks it, and the stored row is
 * what waits for a person. These rows pin what the routes and the inbox rely on:
 * - a parked (parkable) question outlives the turn end and a later prompt;
 * - a permission approval given while the call was parked is consumed by
 *   exactly one re-run of the same call, and a denial by none;
 * - an expired ask waits on nobody;
 * - a hidden worker's ask shows on the root session a person opens.
 */
import type { SessionAsk } from '../projects/lib/session-asks';
import { beforeAll, describe, expect, test } from 'bun:test';
import { connectorCalls, projectSessions, sessionColleagueAccess, sessionPendingPermissions, sessionPendingQuestions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { runWithContext } from '../lib/request-context';
import { stageSnapshot } from '../lib/server-timing';

const { db } = await import('../shared/db');
const { clearOpenQuestions, recordPendingQuestion } = await import('../projects/lib/pending-questions');
const { decidePendingPermission, recordPendingPermission, takeApprovedCall } = await import('../projects/lib/pending-permissions');
const { askExpiresAt, listOpenAsks, liveWaitMsFor, ASK_LIVE_WAIT_MS, sessionHasLiveAsk, surfaceSessionIdOf } = await import('../projects/lib/session-asks');
const { seedProject } = await import('./helpers/integration-fixtures');

type SeededProject = Awaited<ReturnType<typeof seedProject>>;
let project: SeededProject;

async function seedSession(parentSessionId: string | null = null): Promise<string> {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId,
    accountId: project.account_id,
    projectId: project.project_id,
    branchName: `session/${sessionId}`,
    status: 'running',
    parentSessionId,
  });
  return sessionId;
}

const HASH = 'a'.repeat(64);

async function askPermission(sessionId: string, requestId: string, expiresAt = askExpiresAt()) {
  const recorded = await recordPendingPermission({
    accountId: project.account_id,
    projectId: project.project_id,
    sessionId,
    surfaceSessionId: await surfaceSessionIdOf(sessionId),
    requestId,
    runtimeSessionId: 'ses_root',
    tool: 'bash',
    permission: 'bash',
    patterns: ['git push origin main'],
    args: { command: 'git push origin main' },
    argsHash: HASH,
    expiresAt,
  });
  return recorded!;
}

beforeAll(async () => {
  project = await seedProject('session-asks');
});

describe('parked questions', () => {
  test('a parkable question outlives the turn end and a later prompt; another question closes', async () => {
    const sessionId = await seedSession();
    const base = { accountId: project.account_id, projectId: project.project_id, sessionId, questions: [{ question: 'Which way?', header: 'Pick', options: [] }] };
    await recordPendingQuestion({ ...base, requestId: 'que_parked', parkable: true, expiresAt: askExpiresAt() });
    await recordPendingQuestion({ ...base, requestId: 'que_workflow', parkable: false });

    // The turn end and a delivered prompt pass `keepParked`.
    expect(await clearOpenQuestions(sessionId, { keepParked: true })).toBe(1);
    expect(await clearOpenQuestions(sessionId, { askedBefore: new Date(Date.now() + 60_000), keepParked: true })).toBe(0);
    const open = await listOpenAsks({ projectId: project.project_id, sessionIds: [sessionId] });
    expect(open.map((ask) => [ask.kind, ask.request_id])).toEqual([['question', 'que_parked']]);
    // A person's answer (by request id) closes it.
    expect(await clearOpenQuestions(sessionId, { requestId: 'que_parked' })).toBe(1);
    expect(await listOpenAsks({ projectId: project.project_id, sessionIds: [sessionId] })).toEqual([]);
  });
});

describe('permission asks', () => {
  test('an approval given while the call was parked is consumed by exactly one re-run', async () => {
    const sessionId = await seedSession();
    const ask = await askPermission(sessionId, 'perm_once');
    expect(ask.inserted).toBe(true);
    // A relay retry stores nothing new.
    expect((await askPermission(sessionId, 'perm_once')).inserted).toBe(false);
    expect(await takeApprovedCall(sessionId, HASH)).toBeNull();

    expect(await decidePendingPermission({ id: ask.id, decision: 'once', decidedBy: null })).toBe(true);
    // A second decision loses the compare-and-set.
    expect(await decidePendingPermission({ id: ask.id, decision: 'reject', decidedBy: null })).toBe(false);
    const [first, second] = await Promise.all([takeApprovedCall(sessionId, HASH), takeApprovedCall(sessionId, HASH)]);
    expect([first, second].filter(Boolean)).toEqual([{ decision: 'once', permission: 'bash' }]);
    expect(await takeApprovedCall(sessionId, HASH)).toBeNull();
    // Another call (another hash) or another session never uses it.
    expect(await takeApprovedCall(await seedSession(), HASH)).toBeNull();
  });

  test('"Allow for session" on a parked call covers the next call of that kind, reworded or not', async () => {
    const reworded = 'b'.repeat(64);
    const sessionId = await seedSession();
    const ask = await askPermission(sessionId, 'perm_always');
    await decidePendingPermission({ id: ask.id, decision: 'always', decidedBy: null });
    // Only the kind the person allowed, in the session they allowed it for.
    expect(await takeApprovedCall(sessionId, reworded, 'edit')).toBeNull();
    expect(await takeApprovedCall(await seedSession(), reworded, 'bash')).toBeNull();
    expect(await takeApprovedCall(sessionId, reworded, 'bash')).toEqual({ decision: 'always', permission: 'bash' });
    expect(await takeApprovedCall(sessionId, reworded, 'bash')).toBeNull();

    // "Allow once" stays bound to the exact call.
    const once = await seedSession();
    await decidePendingPermission({ id: (await askPermission(once, 'perm_once_exact')).id, decision: 'once', decidedBy: null });
    expect(await takeApprovedCall(once, reworded, 'bash')).toBeNull();
    expect(await takeApprovedCall(once, HASH, 'bash')).toEqual({ decision: 'once', permission: 'bash' });

    // An old unused one opens nothing but its exact call.
    const stale = await seedSession();
    const old = await askPermission(stale, 'perm_always_old');
    await decidePendingPermission({ id: old.id, decision: 'always', decidedBy: null });
    await db.update(sessionPendingPermissions).set({ decidedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() }).where(eq(sessionPendingPermissions.id, old.id));
    expect(await takeApprovedCall(stale, reworded, 'bash')).toBeNull();
    expect(await takeApprovedCall(stale, HASH, 'bash')).toEqual({ decision: 'always', permission: 'bash' });
  });

  test('a denial is never consumed by a re-run', async () => {
    const sessionId = await seedSession();
    const ask = await askPermission(sessionId, 'perm_reject');
    await decidePendingPermission({ id: ask.id, decision: 'reject', decidedBy: null });
    expect(await takeApprovedCall(sessionId, HASH)).toBeNull();
  });

  test('an expired ask waits on nobody and cannot be decided', async () => {
    const sessionId = await seedSession();
    const ask = await askPermission(sessionId, 'perm_expired', new Date(Date.now() - 1_000).toISOString());
    expect(await listOpenAsks({ projectId: project.project_id, sessionIds: [sessionId] })).toEqual([]);
    expect(await decidePendingPermission({ id: ask.id, decision: 'once', decidedBy: null })).toBe(false);
  });

  test('a hidden worker\'s ask shows on its root session, and is live only inside the window', async () => {
    const root = await seedSession();
    const worker = await seedSession(await seedSession(root));
    expect(await surfaceSessionIdOf(worker)).toBe(root);
    const ask = await askPermission(worker, 'perm_worker');
    const onRoot = await listOpenAsks({ projectId: project.project_id, surfaceSessionId: root });
    expect(onRoot.map((a) => [a.id, a.session_id, a.surface_session_id, a.title])).toEqual([
      [`permission:${ask.id}`, worker, root, 'bash: git push origin main'],
    ]);
    expect(await sessionHasLiveAsk(worker)).toBe(true);
    await db
      .update(sessionPendingPermissions)
      .set({ askedAt: new Date(Date.now() - ASK_LIVE_WAIT_MS - 1_000).toISOString() })
      .where(eq(sessionPendingPermissions.id, ask.id));
    expect(await sessionHasLiveAsk(worker)).toBe(false);
  });

  test('connector approvals of any number of workers find their root sessions in one read', async () => {
    const read = async (workers: number) => {
      const pairs: [string, string][] = [];
      for (let i = 0; i < workers; i++) {
        const root = await seedSession();
        const worker = await seedSession(await seedSession(root));
        await db.insert(connectorCalls).values({ accountId: project.account_id, projectId: project.project_id, sessionId: worker, actionPath: 'calendar.list', status: 'pending_approval', expiresAt: null });
        pairs.push([worker, root]);
      }
      return runWithContext('GET', '/asks', async () => {
        const asks = await listOpenAsks({ projectId: project.project_id, sessionIds: pairs.map(([worker]) => worker) });
        expect(asks.map((a) => [a.session_id, a.surface_session_id]).sort()).toEqual(pairs.sort());
        return stageSnapshot().db?.count;
      });
    };
    const one = await read(1);
    expect(one).toBeGreaterThan(0);
    expect(await read(4)).toBe(one);
  });
});

describe('live wait policy', () => {
  test('nobody watches a trigger, an unattended or a worker session: its asks park at once', () => {
    expect(liveWaitMsFor({ origin: 'user', metadata: {}, parentSessionId: null })).toBe(ASK_LIVE_WAIT_MS);
    expect(liveWaitMsFor({ origin: 'trigger', metadata: {}, parentSessionId: null })).toBe(0);
    expect(liveWaitMsFor({ origin: 'user', metadata: { source: 'trigger:nightly' }, parentSessionId: null })).toBe(0);
    expect(liveWaitMsFor({ origin: 'user', metadata: { unattended: true }, parentSessionId: null })).toBe(0);
    expect(liveWaitMsFor({ origin: 'user', metadata: {}, parentSessionId: 'parent' })).toBe(0);
  });
});


describe('ask wire projections', () => {
  test('all four variants preserve exact keys, defaults, newest-first order and limit boundaries', async () => {
    const sessionId = await seedSession();
    const base = { accountId: project.account_id, projectId: project.project_id, sessionId };
    const times = [1, 2, 3, 4].map((day) => `2026-11-0${day}T00:00:00.000Z`);
    const expiresAt = askExpiresAt();
    const [question] = await db.insert(sessionPendingQuestions).values({ ...base, requestId: 'wire_question', questions: { untrusted: true }, askedAt: times[0], expiresAt: null }).returning();
    const [permission] = await db.insert(sessionPendingPermissions).values({ ...base, requestId: 'wire_permission', tool: 'bash', permission: 'bash', patterns: {}, args: null, argsHash: HASH, askedAt: times[1], expiresAt: null }).returning();
    const [approval] = await db.insert(connectorCalls).values({ ...base, actionPath: 'calendar.list', status: 'pending_approval', createdAt: new Date('2026-11-03T00:00:00.000Z'), expiresAt: null }).returning();
    const [access] = await db.insert(sessionColleagueAccess).values({ ...base, title: 'Synthetic colleague', connectors: [], secrets: [], accessHash: HASH, askedAt: times[3], expiresAt }).returning();
    if (!question || !permission || !approval || !access) throw new Error('Synthetic ask insert returned no row');
    const envelope = { session_id: sessionId, surface_session_id: sessionId, agent_name: 'default' };
    const expected: SessionAsk[] = [
      { ...envelope, id: `access:${access.id}`, kind: 'access', request_id: access.id, title: 'A colleague for "Synthetic colleague" needs ', asked_at: times[3], expires_at: expiresAt, access: { colleague: 'Synthetic colleague', connectors: [], secrets: [] } },
      { ...envelope, id: `approval:${approval.executionId}`, kind: 'approval', request_id: approval.executionId, title: 'calendar.list', asked_at: times[2], expires_at: null, approval: { action: 'calendar.list' } },
      { ...envelope, id: `permission:${permission.id}`, kind: 'permission', request_id: 'wire_permission', title: 'Run bash', asked_at: times[1], expires_at: null, permission: { tool: 'bash', permission: 'bash', patterns: [], args: null } },
      { ...envelope, id: `question:${question.id}`, kind: 'question', request_id: 'wire_question', title: 'The agent asks you a question', asked_at: times[0], expires_at: null, question: { questions: { untrusted: true } } },
    ];
    const input = { projectId: project.project_id, sessionIds: [sessionId] };
    expect(await listOpenAsks(input)).toEqual(expected);
    expect(await listOpenAsks({ ...input, limit: 2 })).toEqual(expected.slice(0, 2));
    expect(await listOpenAsks({ ...input, limit: 0 })).toEqual(expected.slice(0, 1));
    expect(await listOpenAsks({ ...input, sessionIds: [] })).toEqual([]);
  });

  test('two kinds asked on the same day sort by time, newest first, and every asked_at is ISO 8601', async () => {
    const sessionId = await seedSession();
    const base = { accountId: project.account_id, projectId: project.project_id, sessionId };
    // The question is asked four hours after the colleague access, on the same day.
    const [question] = await db.insert(sessionPendingQuestions).values({ ...base, requestId: 'same_day_question', questions: { untrusted: true }, askedAt: '2026-11-05T12:00:00.000Z', expiresAt: null }).returning();
    const [access] = await db.insert(sessionColleagueAccess).values({ ...base, title: 'Synthetic colleague', connectors: [], secrets: [], accessHash: HASH, askedAt: '2026-11-05T08:00:00.000Z', expiresAt: askExpiresAt() }).returning();
    const asks = await listOpenAsks({ projectId: project.project_id, sessionIds: [sessionId] });
    expect(asks.map((ask) => [ask.id, ask.asked_at])).toEqual([
      [`question:${question!.id}`, '2026-11-05T12:00:00.000Z'],
      [`access:${access!.id}`, '2026-11-05T08:00:00.000Z'],
    ]);
  });
});
