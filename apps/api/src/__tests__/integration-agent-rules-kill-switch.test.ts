/**
 * KORTIX_AGENT_RULES (config.ts) off: an agent's request is decided as the
 * handlers decided it before the rules (iam/kortix-rules.ts decideListOnly).
 * A rule that blocks stops applying; a people-only operation and a HUMAN_ONLY
 * action are refused, never held; a kortix_permissions list still limits.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { accountMembers, accounts, connectorProjectPolicies, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const userId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
let headers: Record<string, string> = {};

beforeAll(async () => {
  await db.insert(accounts).values({ accountId, name: 'synthetic rules switch' });
  await db.insert(projects).values({ projectId, accountId, name: 'synthetic', repoUrl: 'https://example.com/synthetic.git' });
  const { insertIntoView } = await import('./helpers/compat-views');
  await insertIntoView(db, accountMembers, { userId, accountId, accountRole: 'owner' });
  await db.insert(projectSessions).values({ sessionId, projectId, accountId, branchName: sessionId, createdBy: userId, visibility: 'private', status: 'running', origin: 'backend' });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active', config: {}, metadata: {} });
  const { createAccountToken } = await import('../repositories/account-tokens');
  const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
  const serviceAccountId = await ensureAgentServiceAccount({ accountId, projectId, agentName: 'switch' });
  const token = await createAccountToken({
    accountId, userId, projectId, serviceAccountId, sessionId, name: 'synthetic rules switch',
    agentGrant: { agent: 'switch', permissions: ['project.read', 'project.session.list', 'project.session.read', 'project.delete', 'project.connector.write'], connectors: [] },
  });
  headers = { Authorization: `Bearer ${token.secretKey}` };
  // A workspace rule that blocks the session list for every agent.
  await db.insert(connectorProjectPolicies).values({ projectId, match: 'kortix.sessions.list', action: 'block', position: 0 });
});
afterEach(() => {
  config.KORTIX_AGENT_RULES = true;
});
afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

const call = async (method: string, path: string, body?: unknown) => {
  const { app } = await import('../index');
  const res = await app.request(`/v1/workspaces/${projectId}${path}`, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};

test('on (the default): the workspace rule blocks the listed action → 403 policy_block', async () => {
  const res = await call('GET', '/sessions');
  expect([res.status, res.body?.code, res.body?.operation]).toEqual([403, 'policy_block', 'sessions.list']);
});

test('off: the rule no longer applies → 200; the list still limits → 403 agent_scope_insufficient', async () => {
  config.KORTIX_AGENT_RULES = false;
  expect((await call('GET', '/sessions')).status).toBe(200);
  const secrets = await call('GET', '/secrets');
  expect([secrets.status, secrets.body?.code, secrets.body?.source]).toEqual([403, 'agent_scope_insufficient', 'agent_permissions']);
  // A grant fixes it, so the refusal carries the ask.
  const action = secrets.body?.action as string;
  expect(secrets.body?.request_access).toEqual({ resource_type: 'permission', resource_id: action, level: 'use' });
  expect(secrets.body?.ask).toBe(`kortix access ask permission ${action} --reason "<why>"`);
  expect(String(secrets.body?.message)).toContain(`kortix access ask permission ${action}`);
});

test('off: a people-only operation and a HUMAN_ONLY action are refused, never held for a person', async () => {
  config.KORTIX_AGENT_RULES = false;
  const space = await call('POST', '/spaces', { name: 'synthetic-switch' });
  expect([space.status, space.body?.code]).toEqual([403, 'session_bound_caller']);
  const remove = await call('DELETE', '');
  expect([remove.status, remove.body?.code, remove.body?.operation]).toEqual([403, 'operation_not_for_agents', 'workspaces.delete']);
  const [row] = await db.select({ status: projects.status }).from(projects).where(eq(projects.projectId, projectId));
  expect(row?.status).not.toBe('deleted');
});

test('on: an agent never rewrites the rules that govern it unasked — even with the action in its list → 202, the rules stay', async () => {
  const before = await db.select({ match: connectorProjectPolicies.match }).from(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
  const { app } = await import('../index');
  const res = await app.request(`/v1/connectors/workspaces/${projectId}/policies`, {
    method: 'PUT',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ policies: [{ match: 'kortix.*', action: 'always_run' }], defaultMode: 'allow_all' }),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  expect([res.status, body?.status, body?.operation]).toEqual([202, 'pending_approval', 'connectors.workspace_policies.set']);
  const after = await db.select({ match: connectorProjectPolicies.match }).from(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, projectId));
  expect(after).toEqual(before);
});
