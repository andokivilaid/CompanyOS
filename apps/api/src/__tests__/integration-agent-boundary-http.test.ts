/**
 * The agent boundary (iam/kortix-rules.ts decideAgentBoundary): an agent changes
 * its own config freely and another agent's config only as a person allows —
 * by default it is refused; the Kortix connector's `@agents` and `@agents.<name>`
 * rules decide, and a workspace `kortix.@agents` rule only tightens them. The
 * agent's own resources (its channels, its session's loops, every automation)
 * are its config too. With no person behind the session it calls another agent
 * only where a person allowed it (`@call`).
 * Only the gate's answer is asserted: the handler behind it does the write.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, connectorProjectPolicies, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const salesSessionId = crypto.randomUUID();
let headers: Record<string, string> = {};

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic agent boundary' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'file:///nonexistent/agent-boundary.git' });
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'owner' });
  await db.insert(projectSessions).values({ sessionId, projectId, accountId, branchName: sessionId, createdBy: userId, visibility: 'private', status: 'running', origin: 'backend', agentName: 'worker' });
  // Another agent's session, launched by the same person.
  await db.insert(projectSessions).values({ sessionId: salesSessionId, projectId, accountId, branchName: salesSessionId, createdBy: userId, visibility: 'project', status: 'running', origin: 'backend', agentName: 'sales' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', config: {}, metadata: {} });
  const { createAccountToken } = await import('../repositories/account-tokens');
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'worker' });
  const token = await createAccountToken({
    accountId, userId, projectId, serviceAccountId, sessionId, name: 'synthetic agent boundary',
    agentGrant: { agent: 'worker', permissions: 'all', connectors: [] },
  });
  headers = { Authorization: `Bearer ${token.secretKey}`, 'content-type': 'application/json' };
});
afterEach(async () => {
  await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

const setConfig = async (agent: string) => {
  const { app } = await import('../index');
  const res = await app.request(`/v1/workspaces/${projectId}/agents/${agent}/config`, {
    method: 'PUT', headers, body: JSON.stringify({ block: { description: 'synthetic' } }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};
const rule = (match: string, action: 'always_run' | 'require_approval' | 'block') =>
  db.insert(connectorProjectPolicies).values({ projectId, match, action, position: 0 });

test('its own config passes the gate: the handler answers, not the boundary', async () => {
  const res = await setConfig('worker');
  expect(res.status).not.toBe(202);
  expect(res.body?.code).not.toBe('agent_boundary');
});

test('another agent\'s config is refused by default → 403 agent_boundary', async () => {
  const res = await setConfig('sales');
  expect([res.status, res.body?.code, res.body?.source]).toEqual([403, 'agent_boundary', 'boundary']);
});

test('a workspace rule `kortix.@agents: block` refuses it → 403 agent_boundary', async () => {
  await rule('kortix.@agents', 'block');
  const res = await setConfig('sales');
  expect([res.status, res.body?.code, res.body?.source]).toEqual([403, 'agent_boundary', 'boundary']);
});

test('a workspace rule only tightens: `kortix.@agents.sales: allow` in kortix.yaml is still refused → 403', async () => {
  // Agents can edit kortix.yaml, so its Allow never loosens the boundary. A
  // person allows on the Kortix connector's own rules (`@agents.sales`).
  await rule('kortix.@agents.sales', 'always_run');
  const sales = await setConfig('sales');
  expect([sales.status, sales.body?.code]).toEqual([403, 'agent_boundary']);
});

const call = async (method: string, path: string, body: unknown) => {
  const { app } = await import('../index');
  const res = await app.request(`/v1/workspaces/${projectId}${path}`, { method, headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};

test("another agent's resources are its config: its session's loops, a channel the gate cannot place → 403 agent_boundary; pausing every automation is an emergency stop", async () => {
  const loop = await call('POST', `/sessions/${salesSessionId}/reminders`, { prompt: 'synthetic', every: '1h' });
  expect([loop.status, loop.body?.code]).toEqual([403, 'agent_boundary']);
  // A number the gate cannot find may be any agent's: refused before the handler.
  const number = await call('PATCH', `/channels/phone/numbers/${crypto.randomUUID()}`, { agent_name: 'worker' });
  expect([number.status, number.body?.code]).toEqual([403, 'agent_boundary']);
  const inbox = await call('DELETE', `/channels/email/inboxes/${crypto.randomUUID()}`, {});
  expect([inbox.status, inbox.body?.code]).toEqual([403, 'agent_boundary']);
  // Pausing every automation is the emergency stop any agent may pull; only a person resumes.
  const paused = await call('PATCH', '/automations', { paused: true });
  expect(paused.body?.code).not.toBe('agent_boundary');
  const resumed = await call('PATCH', '/automations', { paused: false });
  expect([resumed.status, resumed.body?.code]).toEqual([403, 'resume_person_only']);
  // The project's switch is its own route, not a trigger named `activation`.
  const projectResumed = await call('PATCH', '/triggers/activation', { paused: false });
  expect([projectResumed.status, projectResumed.body?.code]).toEqual([403, 'resume_person_only']);
});

test('its own session\'s loops pass the gate', async () => {
  const loop = await call('POST', `/sessions/${sessionId}/reminders`, { prompt: 'synthetic', every: '1h' });
  expect(loop.body?.code).not.toBe('agent_boundary');
});

test('with no person behind the session, starting another agent is refused by default; a workspace rule never allows it', async () => {
  const start = await call('POST', '/sessions', { agent_name: 'sales' });
  expect([start.status, start.body?.code]).toEqual([403, 'agent_boundary']);
  await rule('kortix.@call.sales', 'always_run');
  const still = await call('POST', '/sessions', { agent_name: 'sales' });
  expect([still.status, still.body?.code]).toEqual([403, 'agent_boundary']);
  // Prompting another agent's session is a call too.
  const prompt = await call('POST', `/sessions/${salesSessionId}/prompts`, { text: 'synthetic' });
  expect([prompt.status, prompt.body?.code]).toEqual([403, 'agent_boundary']);
});

test('a secret write names every agent whose grant holds it; a manifest it cannot read counts as every agent → 403 agent_boundary', async () => {
  // This workspace's repository cannot be read: the gate cannot tell who holds the secret, so it refuses.
  const set = await call('POST', '/secrets', { name: 'SYNTHETIC_TOKEN', value: 'synthetic' });
  expect([set.status, set.body?.code]).toEqual([403, 'agent_boundary']);
});

test('with no person behind the session, `to: parent` and a prompt override that reach another agent are calls → 403 agent_boundary', async () => {
  // The worker session was started by the sales session: its parent runs sales.
  await db.update(projectSessions).set({ parentSessionId: salesSessionId }).where(eq(projectSessions.sessionId, sessionId));
  try {
    const toParent = await call('POST', `/sessions/${sessionId}/peer-messages`, { to: 'parent', text: 'synthetic' });
    expect([toParent.status, toParent.body?.code]).toEqual([403, 'agent_boundary']);
    const switched = await call('POST', `/sessions/${sessionId}/prompts`, { text: 'synthetic', overrides: { agent: 'sales' } });
    expect([switched.status, switched.body?.code]).toEqual([403, 'agent_boundary']);
    // Its own agent stays its own: no override is not a call.
    const own = await call('POST', `/sessions/${sessionId}/prompts`, { text: 'synthetic', client_message_id: crypto.randomUUID() });
    expect(own.body?.code).not.toBe('agent_boundary');
  } finally {
    await db.update(projectSessions).set({ parentSessionId: null }).where(eq(projectSessions.sessionId, sessionId));
  }
});

test('with no person behind the session, a new session whose first prompt picks another agent is a call → 403 agent_boundary', async () => {
  const start = await call('POST', '/sessions', { pending_prompt: { text: 'synthetic', agent: 'sales' } });
  expect([start.status, start.body?.code]).toEqual([403, 'agent_boundary']);
});

test("the sandbox proxy: the box's own token starting another agent's turn is a call; its own session's turn is not", async () => {
  const { agentCallRefusal } = await import('../sandbox-proxy/forward/access');
  const access = { kind: 'principal' as const, userId, callerSessionId: sessionId, boundCredentialSessionId: sessionId, sandboxAuthored: true };
  const other = await agentCallRefusal(access, { projectId, sessionId: salesSessionId, agentName: 'sales' }, null);
  expect(other?.status).toBe(403);
  expect(((await other?.json()) as { code?: string } | undefined)?.code).toBe('agent_boundary');
  const switched = await agentCallRefusal(access, { projectId, sessionId, agentName: 'worker' }, 'sales');
  expect(switched?.status).toBe(403);
  expect(await agentCallRefusal(access, { projectId, sessionId, agentName: 'worker' }, null)).toBeNull();
  // A person's turn is not an agent's call.
  expect(await agentCallRefusal({ ...access, sandboxAuthored: false }, { projectId, sessionId: salesSessionId, agentName: 'sales' }, null)).toBeNull();
});

test('the sandbox proxy: with a person behind the session, an Ask rule answers 403 approval_required, never a bare boundary refusal', async () => {
  const { agentCallRefusal } = await import('../sandbox-proxy/forward/access');
  const { accountTokens } = await import('@kortix/db');
  const access = { kind: 'principal' as const, userId, callerSessionId: sessionId, boundCredentialSessionId: sessionId, sandboxAuthored: true };
  const { sql } = await import('drizzle-orm');
  const personId = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${personId}::uuid, ${`${personId}@example.test`})`);
  await db.update(accountTokens).set({ onBehalfOfUserId: personId }).where(eq(accountTokens.sessionId, sessionId));
  try {
    // No rule: a person is behind the call, so it runs.
    expect(await agentCallRefusal(access, { projectId, sessionId: salesSessionId, agentName: 'sales' }, null)).toBeNull();
    await rule('kortix.@call.sales', 'require_approval');
    const held = await agentCallRefusal(access, { projectId, sessionId: salesSessionId, agentName: 'sales' }, null);
    expect(held?.status).toBe(403);
    const body = (await held?.json()) as { code?: string; error?: string; request_access?: unknown };
    expect(body.code).toBe('approval_required');
    expect(body.error).toContain(`/sessions/${salesSessionId}/prompts`);
    expect(body.request_access).toBeUndefined();
  } finally {
    await db.update(accountTokens).set({ onBehalfOfUserId: null }).where(eq(accountTokens.sessionId, sessionId));
    await db.execute(sql`delete from auth.users where id = ${personId}::uuid`);
  }
});

test('with no person behind the session, a prompt into another agent\'s session is a call to that agent, whatever agent it picks', async () => {
  const named = await call('POST', `/sessions/${salesSessionId}/prompts`, { text: 'synthetic', overrides: { agent: 'worker' } });
  expect([named.status, named.body?.code]).toEqual([403, 'agent_boundary']);
});

test('with no person behind the session, a peer message into another workspace is a call to any agent, even one with its own name → 403', async () => {
  // A workspace is its account's one project: another workspace is another account's.
  const otherAccountId = crypto.randomUUID();
  const otherProjectId = crypto.randomUUID();
  const otherSessionId = crypto.randomUUID();
  await db.insert(accounts).values({ accountId: otherAccountId, name: 'synthetic other' });
  try {
    await db.insert(projects).values({ projectId: otherProjectId, accountId: otherAccountId, name: 'synthetic other', repoUrl: 'file:///nonexistent/agent-boundary-other.git' });
    await db.insert(projectSessions).values({ sessionId: otherSessionId, projectId: otherProjectId, accountId: otherAccountId, branchName: otherSessionId, createdBy: userId, visibility: 'project', status: 'running', origin: 'backend', agentName: 'worker' });
    const sent = await call('POST', `/sessions/${sessionId}/peer-messages`, { to: otherSessionId, project_id: otherProjectId, text: 'synthetic' });
    expect([sent.status, sent.body?.code]).toEqual([403, 'agent_boundary']);
  } finally {
    await db.delete(accounts).where(eq(accounts.accountId, otherAccountId));
  }
});

test("an agent running a person's loop on its own session runs it as the agent's own work: the turn is not bound to that person", async () => {
  const { projectTriggerRuntime, sessionLifecycleCommands } = await import('@kortix/db');
  const { desc, sql } = await import('drizzle-orm');
  const created = await call('POST', `/sessions/${sessionId}/reminders`, { prompt: 'synthetic loop', every: '1h' });
  expect(created.status).toBeLessThan(300);
  const reminderId = String((created.body?.reminder as { id?: string } | undefined)?.id ?? created.body?.id ?? '');
  expect(reminderId).not.toBe('');
  // The person wrote it.
  await db.update(projectTriggerRuntime)
    .set({ scheduleSpec: sql`jsonb_set(${projectTriggerRuntime.scheduleSpec}, '{reminder,promptAuthorUserId}', to_jsonb(${userId}::text))` })
    .where(eq(projectTriggerRuntime.projectId, projectId));
  const ran = await call('POST', `/sessions/${sessionId}/reminders/${reminderId}/run`, {});
  expect(ran.body?.code).not.toBe('agent_boundary');
  const [row] = await db.select({ payload: sessionLifecycleCommands.payload }).from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.sessionId, sessionId)).orderBy(desc(sessionLifecycleCommands.createdAt)).limit(1);
  expect(row).toBeDefined();
  expect((row!.payload as { bindTurnIdentity?: boolean }).bindTurnIdentity ?? false).toBe(false);
});

test('with no person behind the session, forking a thread in a DM runs that DM\'s agent, whatever the body names → 403 agent_boundary', async () => {
  const { projectSpaces } = await import('@kortix/db');
  const spaceId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  await db.insert(projectSpaces).values({ spaceId, accountId, projectId, kind: 'dm', name: 'sales', dmUserId: userId, dmAgentName: 'sales' });
  await db.insert(projectSessions).values({ sessionId: threadId, projectId, accountId, branchName: threadId, createdBy: userId, visibility: 'project', status: 'running', origin: 'backend', agentName: 'sales', spaceId });
  const forked = await call('POST', '/sessions', { agent_name: 'worker', fork_from_session_id: threadId });
  expect([forked.status, forked.body?.code]).toEqual([403, 'agent_boundary']);
});
