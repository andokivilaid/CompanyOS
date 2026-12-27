/**
 * Integration test (real Postgres, the real create route, Platinum faked at
 * `fetch`): a session born reachable carries the reach mark from its insert,
 * before any box boots (projects/lib/session-create.ts
 * `insertSessionAndBindings`, drives/session-reach.ts
 * `markSessionReachedAtCreate`), so it never mounts its creator's personal
 * folders, even after every share around it ends and its starter is gone.
 *
 * A fork (`fork_from_session_id`) of a session that is marked, shared, or
 * reached carries the mark too: its log holds that session's turns, other
 * people's instructions. A fork of the person's own private session does not.
 * A fork of a private session another principal created (a manager forks a
 * trigger run) is marked too. Session oversight forks nothing: it reads the
 * chat only.
 *
 * A session an outside sender prompts (`metadata.source` email, telegram,
 * discord, phone) is marked at its insert and plans no personal folder for
 * its first box; one created before the mark existed plans none either. A
 * session the person starts in the web app is not marked.
 *
 * Each create goes through a session's own credential, as a turn spawns: a
 * personal token creates `backend` sessions, which are never personal. The
 * model catalog and the sandbox callback probe are stubbed: this local stack
 * has no model key and its API URL is loopback.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as realCatalog from '../llm-gateway/models/servable-catalog';
import * as realProbe from '../projects/lib/session-callback-probe';

mock.module('../llm-gateway/models/servable-catalog', () => ({ ...realCatalog, servableProjectCatalog: async () => ({ models: { 'kortix/probe': {} } }) }));
mock.module('../projects/lib/session-callback-probe', () => ({ ...realProbe, sandboxCallbackUnreachableReason: () => null, sandboxCallbackDeadTunnelReason: async () => null }));

const { eq, inArray } = await import('drizzle-orm');
const { accounts, projectSessions, projects, sessionLogThreads, sessionLogs, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { sessionFilesScopeFor, sessionVolumeMounts } = await import('../drives/service');
const { createAccountToken } = await import('../repositories/account-tokens');
const { invalidateSessionOversight } = await import('../iam/session-oversight');
const { createProjectSession } = await import('../projects/lib/sessions');
const { cleanupFixtures, platinum } = await import('./helpers/config-import');
const { MERGE_GRANT, call, installFollowSuite, person, startSession } = await import('./helpers/project-folder-follow');
const { remintWorld } = await import('./helpers/project-folder-follow-remint');

installFollowSuite('project-folder-follow-sticky-create');
afterAll(cleanupFixtures);

type World = Awaited<ReturnType<typeof remintWorld>>;
type Person = Awaited<ReturnType<typeof person>>;

async function plansPersonalFolder(w: World, launcher: Person, sessionId: string): Promise<boolean> {
  const plan = await sessionVolumeMounts({ accountId: w.accountId, projectId: w.projectId, sessionId, bootingUserId: launcher.userId, agentName: 'helper' });
  return !!plan?.mounts.some((m) => m.role === 'me' || m.viaPerson);
}

async function rowOf(sessionId: string) {
  const [row] = await db
    .select({ visibility: projectSessions.visibility, origin: projectSessions.origin, parentSessionId: projectSessions.parentSessionId, reachedByOthersAt: projectSessions.reachedByOthersAt })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId));
  return row;
}

/** POST …/sessions as the holder of `key`; answers the new session id. */
async function create(w: World, key: string, body: Record<string, unknown>): Promise<string> {
  const res = await call(key, 'POST', `/v1/workspaces/${w.projectId}/sessions`, { agent_name: 'helper', ...body });
  const text = await res.text();
  expect({ status: res.status, text }).toMatchObject({ status: 201 });
  return JSON.parse(text).session_id as string;
}

const share = (w: World, by: Person, sessionId: string, mode: 'project' | 'private') =>
  call(by.key, 'PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/sharing`, { mode });

/** The session's own credential (what its turn spawns with), with `permissions` added. It is live while the session's box is: the box runs. */
async function sessionKey(w: World, launcher: Person, sessionId: string, permissions: readonly string[] = []): Promise<string> {
  const ext = `sbx-sticky-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId: ext, status: 'active' });
  platinum.sandboxes.set(ext, new Map());
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: launcher.userId,
    projectId: w.projectId,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: { ...MERGE_GRANT, permissions: [...MERGE_GRANT.permissions, 'workspace.session.start', 'workspace.agent.read', ...permissions] },
    onBehalfOfUserId: launcher.userId,
  });
  return token.secretKey;
}

describe('a session born reachable is marked at its insert', () => {
  test("S is shared; S's turn starts S2; S2's turn starts C (private, as S2 is); the share is withdrawn and S and S2 deleted: C stays not personal", async () => {
    const w = await remintWorld('sticky-create-chain');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await startSession(w, launcher);
    expect((await share(w, launcher, s.sessionId, 'project')).status).toBe(200);
    const s2 = await startSession(w, launcher);
    await db.update(projectSessions).set({ parentSessionId: s.sessionId }).where(eq(projectSessions.sessionId, s2.sessionId));
    const c = await create(w, await sessionKey(w, launcher, s2.sessionId), {});
    expect(await rowOf(c)).toMatchObject({ visibility: 'private', origin: 'user', parentSessionId: s2.sessionId, reachedByOthersAt: expect.any(Date) });
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [s.sessionId, s2.sessionId]));
    expect(await plansPersonalFolder(w, launcher, c)).toBe(false);
    expect((await sessionFilesScopeFor(c, launcher.userId))?.scope).toBe('session');
  });

  test("S's turn spawns C with S's credential: C is created project-visible; S is made private and deleted, C made private: C stays not personal", async () => {
    const w = await remintWorld('sticky-create-spawn');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await startSession(w, launcher);
    expect((await share(w, launcher, s.sessionId, 'project')).status).toBe(200);
    const c = await create(w, await sessionKey(w, launcher, s.sessionId), {});
    expect(await rowOf(c)).toMatchObject({ visibility: 'project', origin: 'user', parentSessionId: s.sessionId, reachedByOthersAt: expect.any(Date) });
    expect((await share(w, launcher, s.sessionId, 'private')).status).toBe(200);
    await db.delete(projectSessions).where(eq(projectSessions.sessionId, s.sessionId));
    expect((await share(w, launcher, c, 'private')).status).toBe(200);
    expect((await rowOf(c))?.visibility).toBe('private');
    expect(await plansPersonalFolder(w, launcher, c)).toBe(false);
    expect((await sessionFilesScopeFor(c, launcher.userId))?.scope).toBe('session');
  });

  test("negative control: a private session no other person reached starts C: C is not marked and plans its creator's folder", async () => {
    const w = await remintWorld('sticky-create-own');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const p = await startSession(w, launcher);
    const c = await create(w, await sessionKey(w, launcher, p.sessionId), {});
    expect(await rowOf(c)).toMatchObject({ visibility: 'private', origin: 'user', parentSessionId: p.sessionId, reachedByOthersAt: null });
    expect(await plansPersonalFolder(w, launcher, c)).toBe(true);
    expect((await sessionFilesScopeFor(c, launcher.userId))?.scope).toBe('person');
  });
});

describe("a fork of a reached session is reached", () => {
  /** A complete history for `sessionId`, so a fork can copy it (projects/session-log-fork.ts). */
  async function withHistory(w: World, sessionId: string): Promise<void> {
    await db.insert(sessionLogs).values({ sessionId, projectId: w.projectId, accountId: w.accountId, v: 1, harnessCurrent: 'pi', restoreGrade: 'native', journalSeenAt: new Date(), record: { session_id: sessionId, title: 'Synthetic conversation' } });
    await db.insert(sessionLogThreads).values({ sessionId, threadId: 'synthetic-root', v: 1, record: { thread_id: 'synthetic-root', parent_thread_id: null } });
  }

  /** The launcher forks `sourceId` from their own private session's credential; answers the fork's id. */
  async function fork(w: World, launcher: Person, sourceId: string): Promise<string> {
    const caller = await startSession(w, launcher);
    return create(w, await sessionKey(w, launcher, caller.sessionId, ['workspace.session.read']), { fork_from_session_id: sourceId });
  }

  test("a fork of a shared session, and of a session shared once and made private again, is marked and plans no personal folder", async () => {
    const w = await remintWorld('sticky-fork-reached');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const shared = await startSession(w, launcher);
    const once = await startSession(w, launcher);
    for (const source of [shared, once]) {
      await withHistory(w, source.sessionId);
      expect((await share(w, launcher, source.sessionId, 'project')).status).toBe(200);
    }
    expect((await share(w, launcher, once.sessionId, 'private')).status).toBe(200);
    for (const source of [shared, once]) {
      const f = await fork(w, launcher, source.sessionId);
      expect(await rowOf(f)).toMatchObject({ origin: 'user', reachedByOthersAt: expect.any(Date) });
      await db.update(projectSessions).set({ visibility: 'private' }).where(eq(projectSessions.sessionId, f));
      expect(await plansPersonalFolder(w, launcher, f)).toBe(false);
    }
  });

  test("a manager forks a private trigger run no person started: the fork is marked", async () => {
    const w = await remintWorld('sticky-fork-foreign');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const manager = await person(w, 'manager', { projectRole: 'manager' });
    const source = await startSession(w, launcher);
    await withHistory(w, source.sessionId);
    // A trigger's run: its row names the agent's service account, never a person.
    await db
      .update(projectSessions)
      .set({ createdBy: crypto.randomUUID(), initiatorType: 'trigger', origin: 'schedule' })
      .where(eq(projectSessions.sessionId, source.sessionId));
    expect(await rowOf(source.sessionId)).toMatchObject({ visibility: 'private', reachedByOthersAt: null });
    const f = await create(w, manager.key, { fork_from_session_id: source.sessionId });
    expect(await rowOf(f)).toMatchObject({ reachedByOthersAt: expect.any(Date) });
  });

  test("an account admin with session oversight cannot fork another person's private session: 404, nothing created", async () => {
    const w = await remintWorld('sticky-fork-oversight');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const admin = await person(w, 'admin', { accountRole: 'admin', projectRole: 'manager' });
    const source = await startSession(w, launcher);
    await withHistory(w, source.sessionId);
    await db.update(accounts).set({ adminsSeeAllSessions: true }).where(eq(accounts.accountId, w.accountId));
    invalidateSessionOversight();
    try {
      const before = await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, w.projectId));
      const res = await call(admin.key, 'POST', `/v1/workspaces/${w.projectId}/sessions`, { agent_name: 'helper', fork_from_session_id: source.sessionId });
      expect(res.status).toBe(404);
      const after = await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, w.projectId));
      expect(after.length).toBe(before.length);
    } finally {
      await db.update(accounts).set({ adminsSeeAllSessions: false }).where(eq(accounts.accountId, w.accountId));
      invalidateSessionOversight();
    }
  });

  test("negative control: a fork of the person's own private session, no other person reached: not marked, plans their folder", async () => {
    const w = await remintWorld('sticky-fork-own');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const own = await startSession(w, launcher);
    await withHistory(w, own.sessionId);
    const f = await fork(w, launcher, own.sessionId);
    expect(await rowOf(f)).toMatchObject({ visibility: 'private', origin: 'user', reachedByOthersAt: null });
    expect(await plansPersonalFolder(w, launcher, f)).toBe(true);
  });
});

describe('a session an outside sender prompts is marked at its insert', () => {
  /** The create a channel makes (channels/core/conversation.ts): a person's private session with `metadata.source`. */
  async function channelSession(w: World, launcher: Person, source: string | null): Promise<string> {
    const [project] = await db.select().from(projects).where(eq(projects.projectId, w.projectId));
    const created = await createProjectSession({
      project: project!, userId: launcher.userId, requestingPrincipalType: 'human', visibility: 'private',
      body: { agent_name: 'helper' }, ...(source ? { metadata: { source } } : {}),
    });
    expect(created.error).toBeUndefined();
    return created.row!.sessionId;
  }

  test('email, telegram, discord and phone: marked, and the first box plans no personal folder', async () => {
    const w = await remintWorld('sticky-create-outside');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    for (const source of ['email', 'telegram', 'discord', 'phone']) {
      const s = await channelSession(w, launcher, source);
      expect({ source, row: await rowOf(s) }).toMatchObject({ source, row: { visibility: 'private', origin: 'user', reachedByOthersAt: expect.any(Date) } });
      expect({ source, plans: await plansPersonalFolder(w, launcher, s) }).toEqual({ source, plans: false });
      // A session created before the mark existed (no mark): still never personal.
      await db.update(projectSessions).set({ reachedByOthersAt: null }).where(eq(projectSessions.sessionId, s));
      expect({ source, unmarked: await plansPersonalFolder(w, launcher, s) }).toEqual({ source, unmarked: false });
    }
  });

  test('negative control: a session the person starts in the web app is not marked and plans their folder', async () => {
    const w = await remintWorld('sticky-create-web');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const s = await channelSession(w, launcher, null);
    expect(await rowOf(s)).toMatchObject({ visibility: 'private', origin: 'user', reachedByOthersAt: null });
    expect(await plansPersonalFolder(w, launcher, s)).toBe(true);
  });
});
