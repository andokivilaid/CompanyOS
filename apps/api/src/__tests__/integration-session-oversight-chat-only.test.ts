/**
 * Integration test (real local PostgreSQL, the real routes and the real sandbox
 * proxy; only the provider's address lookup points at a local fake box):
 * account session oversight reads the chat only.
 *
 * An account admin with "admins see all sessions" on reaches another person's
 * private session through oversight. The admin reads the session, its messages
 * and its queued prompts. The admin starts no turn, reaches no box (the proxy,
 * the session's folders) and changes nobody's reach (sharing): each answers
 * 403, the REST routes with `session_read_only`. A content-free admin action
 * (rename, stop, delete, restore) works as before. Restart and recover boot a
 * box, whose first turn may be the session's stored `initial_prompt`: 403
 * `session_read_only`. The creator keeps full access.
 *
 * A private Space: oversight sees it but neither shares it (which would open
 * every session in it to the admin) nor writes the instructions its sessions
 * read at every turn. Its creator does both. Oversight files no new session
 * in it either: 404 `group_not_found`, as for a Space the caller does not see.
 *
 * Oversight never counts as "may prompt" (notifications/access.ts
 * `mayPromptSessions`): the admin, and the admin's agent, start no turn in the
 * private session through any path that asks it. Each path answers its own
 * refusal: a peer message is `refused` and `can_receive` is false, a held
 * message approved later is `refused`, a request-changes note is recorded and
 * not delivered, a request names no origin
 * it may not prompt (403 `CR_SESSION_CANNOT_PROMPT`), the peer and team routes
 * load no session (404), and a merge notice of a request the admin opened
 * skips the session. The creator and a person the session is shared with may
 * still prompt.
 *
 * PATCH under oversight renames only: any other field answers 403
 * `session_read_only` and changes nothing. `metadata.inbound` and
 * `metadata.agent_handle` are set only by the creator or the session itself.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/** The fake box: counts the requests that reach it. */
const boxHits: string[] = [];
const box = Bun.serve({
  port: 0,
  fetch: (req) => {
    boxHits.push(new URL(req.url).pathname);
    return Response.json([{ name: 'a.txt', type: 'file' }]);
  },
});

const realProviders = await import('../platform/providers');
mock.module('../platform/providers', () => ({
  ...realProviders,
  getProvider: (name: string) => ({
    name,
    ingressCacheTtlMs: 5 * 60 * 1000,
    routeIngress: (request: { port: number }) => ({ effectivePort: request.port }),
    resolveIngress: async () => ({ url: `http://127.0.0.1:${box.port}`, headers: {} }),
  }),
}));

const {
  accountMembers,
  accounts,
  changeRequests,
  projectSessionGrants,
  projectSessionGroupMembers,
  projectSessionGroups,
  projectSessions,
  projects,
  sessionLifecycleCommands,
  sessionPeerMessages,
  sessionSandboxes,
} = await import('@kortix/db');
const { eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { db } = await import('../shared/db');
const { invalidateSessionOversight } = await import('../iam/session-oversight');
const { createAccountToken } = await import('../repositories/account-tokens');
const { insertIntoView } = await import('./helpers/compat-views');
const { loadSessionAccessRows, mayPromptSessions, maySeeSessions } = await import('../notifications/access');
const { noticesCreatorMayPrompt } = await import('../projects/lib/change-request-triggers');
const { resolveRequestedSessionGroup } = await import('../projects/lib/session-create');

const run = crypto.randomUUID().slice(0, 8);
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const CREATOR = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
/** A member the creator shared a session with (`SHARED`), and a member of `SPACE_TWO`. */
const MEMBER = crypto.randomUUID();
const USERS = [CREATOR, ADMIN, MEMBER];
const SESSION = crypto.randomUUID();
/** The admin's own private session: its agent is the admin's agent. */
const ADMIN_SESSION = crypto.randomUUID();
/** A session of the creator shared with `MEMBER` alone (a grant). */
const SHARED = crypto.randomUUID();
const SPACE = crypto.randomUUID();
/** A second private Space of the creator, with `MEMBER` in it. */
const SPACE_TWO = crypto.randomUUID();
const CR = crypto.randomUUID();
const EXTERNAL_ID = `sbx_oversight_${run}`;
const keys = { creator: '', admin: '', member: '', adminAgent: '' };
const minted: string[] = [];

const rest = (method: string, path: string, secret: string, body?: unknown) => call(method, `/sessions/${SESSION}${path}`, secret, body);

async function call(method: string, path: string, secret: string, body?: unknown) {
  const res = await app.request(`/v1/projects/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

/** A box request through the user-facing proxy; returns its status and the box requests it caused. */
async function proxied(secret: string) {
  const before = boxHits.length;
  const res = await app.request(`/v1/p/${EXTERNAL_ID}/8000/file?path=/workspace`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  await res.arrayBuffer();
  return { status: res.status, boxRequests: boxHits.length - before };
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: `oversight-${run}`, adminsSeeAllSessions: true });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: CREATOR, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
    { userId: ADMIN, accountId: ACCOUNT, accountRole: 'admin' as const, isSuperAdmin: false },
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: `oversight-${run}`,
    repoUrl: 'https://example.test/oversight.git',
    metadata: { experimental: { session_groups: true, agent_teams: true } },
  });
  await db.insert(projectSessionGroups).values({
    groupId: SPACE,
    accountId: ACCOUNT,
    projectId: PROJECT,
    name: `creator space ${run}`,
    position: 0,
    visibility: 'private',
    createdBy: CREATOR,
  });
  await db.insert(projectSessionGroups).values({
    groupId: SPACE_TWO,
    accountId: ACCOUNT,
    projectId: PROJECT,
    name: `creator space two ${run}`,
    position: 1,
    visibility: 'private',
    createdBy: CREATOR,
  });
  await db.insert(projectSessionGroupMembers).values({ groupId: SPACE_TWO, userId: MEMBER, addedBy: CREATOR });
  await db.insert(projectSessions).values({
    sessionId: SESSION,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: `session/${SESSION}`,
    agentName: 'kortix',
    createdBy: CREATOR,
    visibility: 'private',
    status: 'running',
    metadata: { name: 'creator plan' },
  });
  for (const [sessionId, createdBy, visibility] of [[ADMIN_SESSION, ADMIN, 'private'], [SHARED, CREATOR, 'restricted']] as const) {
    await db.insert(projectSessions).values({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: `session/${sessionId}`,
      agentName: 'kortix',
      createdBy,
      visibility,
      status: 'running',
      metadata: { name: `${visibility} session` },
    });
  }
  await db.insert(projectSessionGrants).values({ sessionId: SHARED, principalType: 'member', principalId: MEMBER });
  // A live box: a session token is authority only while its box is active.
  await db.insert(sessionSandboxes).values({
    sandboxId: crypto.randomUUID(),
    sessionId: ADMIN_SESSION,
    accountId: ACCOUNT,
    projectId: PROJECT,
    externalId: `sbx_oversight_admin_${run}`,
    provider: 'platinum',
    status: 'active',
    baseUrl: `http://127.0.0.1:${box.port}`,
    config: { serviceKey: `sk_oversight_admin_${run}` },
    deadlineAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  // A request the creator's session opened.
  await db.insert(changeRequests).values({
    crId: CR,
    accountId: ACCOUNT,
    projectId: PROJECT,
    number: 1,
    title: 'From the creator session',
    baseRef: 'main',
    headRef: `cr-${run}`,
    createdBy: CREATOR,
    originSessionId: SESSION,
  });
  await db.insert(sessionSandboxes).values({
    sandboxId: crypto.randomUUID(),
    sessionId: SESSION,
    accountId: ACCOUNT,
    projectId: PROJECT,
    externalId: EXTERNAL_ID,
    provider: 'platinum',
    status: 'active',
    baseUrl: `http://127.0.0.1:${box.port}`,
    config: { serviceKey: `sk_oversight_${run}` },
    deadlineAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  for (const [who, userId] of [['creator', CREATOR], ['admin', ADMIN], ['member', MEMBER]] as const) {
    const token = await createAccountToken({ accountId: ACCOUNT, userId, projectId: PROJECT, name: `oversight-${run}` });
    keys[who] = token.secretKey;
    minted.push(token.tokenId);
  }
  // The admin's agent: a token bound to the admin's own session.
  const agent = await createAccountToken({ accountId: ACCOUNT, userId: ADMIN, projectId: PROJECT, sessionId: ADMIN_SESSION, name: `oversight-agent-${run}` });
  keys.adminAgent = agent.secretKey;
  minted.push(agent.tokenId);
  invalidateSessionOversight();
});

afterAll(async () => {
  box.stop(true);
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  mock.restore();
});

describe('account session oversight reads the chat only', () => {
  test('the admin reads the session, its message authors, its queued prompts and its log (200, or the log\'s own 404)', async () => {
    expect((await rest('GET', '', keys.admin)).status).toBe(200);
    expect((await rest('GET', '/message-authors', keys.admin)).status).toBe(200);
    expect((await rest('GET', '/prompts', keys.admin)).status).toBe(200);
    // No log is stored yet: the read gate passed, and the log route names why it has nothing.
    const log = await rest('GET', '/log', keys.admin);
    expect(log.status).toBe(404);
    expect(log.body.code).toBe('session_log_missing');
  });

  test('the admin starts no turn: a prompt answers 403 session_read_only', async () => {
    const res = await rest('POST', '/prompts', keys.admin, {});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('session_read_only');
  });

  test('the admin reaches no box: the proxy answers 403 and the box gets no request', async () => {
    expect(await proxied(keys.admin)).toEqual({ status: 403, boxRequests: 0 });
  });

  test("the admin reads none of the session's folders: 403 session_read_only", async () => {
    const res = await rest('GET', '/drives', keys.admin);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('session_read_only');
  });

  test('the admin changes nobody\'s reach: sharing answers 403 session_read_only and the session stays private', async () => {
    const res = await rest('PUT', '/sharing', keys.admin, { mode: 'project' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('session_read_only');
    const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, SESSION));
    expect(row?.visibility).toBe('private');
  });

  test('the admin keeps a content-free action: a rename answers 200', async () => {
    expect((await rest('PATCH', '', keys.admin, { name: 'renamed by admin' })).status).toBe(200);
  });

  test('the creator keeps full access: the session, its folders and its box', async () => {
    expect((await rest('GET', '', keys.creator)).status).toBe(200);
    expect((await rest('GET', '/drives', keys.creator)).status).toBe(200);
    expect(await proxied(keys.creator)).toEqual({ status: 200, boxRequests: 1 });
  });
});

describe("a private Space under account session oversight", () => {
  const spaceVisibility = async () =>
    (await db.select({ visibility: projectSessionGroups.visibility }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE)))[0]?.visibility;

  test('the admin cannot share it: 403 group_manage_forbidden, and it stays private', async () => {
    const res = await call('PUT', `/session-groups/${SPACE}/sharing`, keys.admin, { visibility: 'project' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('group_manage_forbidden');
    expect(await spaceVisibility()).toBe('private');
  });

  test('the admin cannot write the instructions its sessions read: 403 group_manage_forbidden', async () => {
    const res = await call('PATCH', `/session-groups/${SPACE}`, keys.admin, { instructions: 'admin instructions' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('group_manage_forbidden');
  });

  test('its creator writes the instructions and shares it (200)', async () => {
    expect((await call('PATCH', `/session-groups/${SPACE}`, keys.creator, { instructions: 'creator instructions' })).status).toBe(200);
    expect((await call('PUT', `/session-groups/${SPACE}/sharing`, keys.creator, { visibility: 'project' })).status).toBe(200);
    expect(await spaceVisibility()).toBe('project');
  });
});

/** Every delivery queued for the creator's private session. */
async function queuedForSession(): Promise<string[]> {
  const rows = await db.select({ payload: sessionLifecycleCommands.payload }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, SESSION));
  return rows.map((row) => String((row.payload as { source?: unknown } | null)?.source ?? 'unknown'));
}

describe('oversight never counts as "may prompt": no path starts a turn in the private session', () => {
  test('the access rule: oversight reads the session and may not prompt it; the creator and the person it is shared with may', async () => {
    const rows = [SESSION, SHARED];
    expect([...(await maySeeSessions(ADMIN, [...(await loadSessionAccessRows(rows)).values()]))].sort()).toEqual([SESSION, SHARED].sort());
    expect([...(await mayPromptSessions(ADMIN, ACCOUNT, rows))]).toEqual([]);
    expect([...(await mayPromptSessions(CREATOR, ACCOUNT, rows))].sort()).toEqual([SESSION, SHARED].sort());
    expect([...(await mayPromptSessions(MEMBER, ACCOUNT, rows))]).toEqual([SHARED]);
  });

  test("the admin's agent sends a peer message to the session: refused, nothing queued", async () => {
    const res = await call('POST', `/sessions/${ADMIN_SESSION}/peer-messages`, keys.adminAgent, { to: SESSION, message: 'from the admin agent' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('refused');
    expect(await queuedForSession()).toEqual([]);
  });

  test("the admin sends one for their own session: refused, nothing queued; the session's row says it cannot receive", async () => {
    const res = await call('POST', `/sessions/${ADMIN_SESSION}/peer-messages`, keys.admin, { to: SESSION, message: 'from the admin' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('refused');
    expect(await queuedForSession()).toEqual([]);
    const reachable = await call('GET', `/sessions/${ADMIN_SESSION}/reachable?scope=project`, keys.adminAgent);
    expect(reachable.status, JSON.stringify(reachable.body)).toBe(200);
    const row = (reachable.body.agents as Array<{ session_id: string; can_receive: boolean }>).find((agent) => agent.session_id === SESSION);
    expect(row).toBeDefined();
    expect(row!.can_receive).toBe(false);
  });

  test("a held message of the admin's session that the creator approves later: refused, nothing queued", async () => {
    const id = `msg_${run}_held`;
    await db.insert(sessionPeerMessages).values({
      id,
      projectId: PROJECT,
      fromSessionId: ADMIN_SESSION,
      fromHandle: 'admin',
      toSessionId: SESSION,
      toHandle: 'creator',
      type: 'message',
      message: 'held from the admin',
      status: 'held',
      actorUserId: ADMIN,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const res = await rest('POST', `/peer-messages/${id}/approve`, keys.creator);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('refused');
    expect(await queuedForSession()).toEqual([]);
  });

  test('the admin speaks for the session on the peer and team routes: 404, as for a session they cannot see', async () => {
    expect((await rest('POST', '/peer-messages', keys.admin, { to: ADMIN_SESSION, message: 'as the creator session' })).status).toBe(404);
    expect((await rest('POST', '/tasks', keys.admin, { subject: 'a task from the admin' })).status).toBe(404);
    expect(await queuedForSession()).toEqual([]);
  });

  test("the admin's request-changes note on the session's request: recorded, not delivered", async () => {
    const res = await call('POST', '/change-requests/1/request-changes', keys.admin, { feedback: 'change this' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.delivering).toBe(false);
    expect(await queuedForSession()).toEqual([]);
  });

  test('the admin opens a request that names the session as its origin: 403 CR_SESSION_CANNOT_PROMPT', async () => {
    const res = await call('POST', '/change-requests', keys.admin, { title: 'From the admin', head_ref: `admin-${run}`, session_id: SESSION });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code).toBe('CR_SESSION_CANNOT_PROMPT');
  });

  test("a merge notice of a request the admin opened skips the session; the creator's own request's notice goes", async () => {
    const notices = [{ sessionId: SESSION, createdBy: ADMIN }, { sessionId: SESSION, createdBy: CREATOR }];
    expect(await noticesCreatorMayPrompt(ACCOUNT, notices)).toEqual([{ sessionId: SESSION, createdBy: CREATOR }]);
  });
});

describe('the content-free lifecycle actions stay open to oversight', () => {
  /** A private session of the creator with no box, for one action. */
  async function privateSession(label: string): Promise<string> {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      branchName: `session/${sessionId}`,
      agentName: 'kortix',
      createdBy: CREATOR,
      visibility: 'private',
      status: 'running',
      metadata: { name: label },
    });
    return sessionId;
  }

  const deletedAt = async (sessionId: string) => {
    const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    return ((row?.metadata ?? {}) as Record<string, unknown>).deletedAt;
  };

  // Stop reaches its service: the answer is the service's own (this session
  // has no box), never the gate's 403 session_read_only or 404.
  test('the admin stops it: the answer comes from the action, not the gate', async () => {
    const sessionId = await privateSession('lifecycle admin');
    expect(await call('POST', `/sessions/${sessionId}/stop`, keys.admin)).toEqual({ status: 404, body: { error: 'Session sandbox not found' } });
  });

  // Restart and recover boot a box, and a box of a session that never ran
  // runs its stored `initial_prompt` as the first turn: a turn oversight may
  // not start. The session is left as it was.
  test('the admin is refused restart and recover with 403 session_read_only; the creator stored a first prompt, and no box runs it', async () => {
    const sessionId = await privateSession('lifecycle admin boot');
    await db
      .update(projectSessions)
      .set({ metadata: { name: 'lifecycle admin boot', initial_prompt: 'synthetic first prompt' } })
      .where(eq(projectSessions.sessionId, sessionId));
    for (const suffix of ['/restart', '/recover'] as const) {
      const res = await call('POST', `/sessions/${sessionId}${suffix}`, keys.admin);
      expect({ suffix, status: res.status, code: (res.body as { code?: string }).code }).toEqual({ suffix, status: 403, code: 'session_read_only' });
    }
    expect(await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId))).toEqual([]);
  });

  test('the admin deletes it and restores it (200 each)', async () => {
    const sessionId = await privateSession('lifecycle admin delete');
    expect((await call('DELETE', `/sessions/${sessionId}`, keys.admin)).status).toBe(200);
    expect(typeof (await deletedAt(sessionId))).toBe('string');
    expect((await call('POST', `/sessions/${sessionId}/restore`, keys.admin)).status).toBe(200);
    expect(await deletedAt(sessionId)).toBeUndefined();
  });

  test('negative control: a member without oversight gets the gate\'s 404 for every action', async () => {
    const sessionId = await privateSession('lifecycle member');
    for (const [method, suffix] of [['POST', '/stop'], ['POST', '/restart'], ['POST', '/recover'], ['DELETE', ''], ['POST', '/restore']] as const) {
      expect(await call(method, `/sessions/${sessionId}${suffix}`, keys.member)).toEqual({ status: 404, body: { error: 'Not found' } });
    }
    expect(await deletedAt(sessionId)).toBeUndefined();
  });
});

describe('PATCH under oversight renames only', () => {
  const metadataOf = async (sessionId: string) =>
    ((await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.metadata ?? {}) as Record<string, unknown>;

  test("metadata.inbound, metadata.agent_handle and labels answer 403 session_read_only, and nothing changes", async () => {
    for (const body of [{ metadata: { inbound: 'refuse' } }, { metadata: { agent_handle: 'admin-handle' } }, { name: 'renamed again', labels: ['admin'] }]) {
      const res = await rest('PATCH', '', keys.admin, body);
      expect({ body, status: res.status, code: res.body.code }).toEqual({ body, status: 403, code: 'session_read_only' });
    }
    const metadata = await metadataOf(SESSION);
    expect(metadata.inbound).toBeUndefined();
    expect(metadata.agent_handle).toBeUndefined();
    expect(metadata.custom_name).toBe('renamed by admin');
  });

  test('a person the session is shared with sets neither: 403', async () => {
    for (const metadata of [{ inbound: 'refuse' }, { agent_handle: 'member-handle' }]) {
      const res = await call('PATCH', `/sessions/${SHARED}`, keys.member, { metadata });
      expect({ metadata, status: res.status }).toEqual({ metadata, status: 403 });
    }
    const metadata = await metadataOf(SHARED);
    expect(metadata.inbound).toBeUndefined();
    expect(metadata.agent_handle).toBeUndefined();
  });

  test('the creator sets both (200)', async () => {
    const res = await rest('PATCH', '', keys.creator, { metadata: { inbound: 'hold', agent_handle: 'creator-handle' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await metadataOf(SESSION)).toMatchObject({ inbound: 'hold', agent_handle: 'creator-handle' });
  });
});

describe('oversight files no session into a private Space', () => {
  const resolveFor = (userId: string) =>
    resolveRequestedSessionGroup({
      project: { projectId: PROJECT, accountId: ACCOUNT, metadata: { experimental: { session_groups: true } } },
      userId,
      requestingPrincipalType: 'human',
      body: { group_id: SPACE_TWO },
    } as unknown as Parameters<typeof resolveRequestedSessionGroup>[0]);

  test('the admin: 404 group_not_found, on the create route too; a member of the Space files there', async () => {
    expect(await resolveFor(ADMIN)).toMatchObject({ error: { status: 404, body: { code: 'group_not_found' } } });
    const res = await call('POST', '/sessions', keys.admin, { group_id: SPACE_TWO });
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.code).toBe('group_not_found');
    expect(await resolveFor(MEMBER)).toEqual({ groupId: SPACE_TWO, privateGroup: true });
    expect(await resolveFor(CREATOR)).toEqual({ groupId: SPACE_TWO, privateGroup: true });
  });
});
