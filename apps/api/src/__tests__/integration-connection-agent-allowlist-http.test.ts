/**
 * KRTX-5245: a per-connection AGENT allowlist on a shared connector account.
 *
 * The allowlist is the account's audience (`connection` object grants in
 * `kortix.role_assignments`) narrowed to an agent's service account. This
 * suite drives the REAL app and PostgreSQL through `POST .../call`, the one
 * route the CLI (`kortix connectors call`), the SDK and the MCP
 * `call_connector` tool all reach:
 *
 *   two shared accounts on one connector, A ("Outbound mailbox") and B
 *   ("General mailbox"), and three governed agents, `outbound`, `general`,
 *   `engineering`, each with its own service account.
 *
 *   A granted to `outbound` only -> `outbound` runs as A by label, by id and
 *   as the default; `general` and `engineering` are refused A every way they
 *   can name it, never reach A's credential, and still run as B.
 *
 * The upstream stub records the bearer each call carried, so "no provider
 * call with A's credential" is observed, not inferred.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  accountMembers,
  accountTokens,
  connectorActions,
  connectorConnections,
  connectors,
  projectMembers,
  projectSessions,
  projects,
  roleAssignments,
  serviceAccounts,
  sessionSandboxes,
} from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { config } from '../config';
import { upsertConnectionCredential } from '../connectors/credentials';
import { clearAuthorizeCaches } from '../iam/authorize';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { deleteFromView, insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

const ADMIN = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const SLUG = 'mail_allowlist';
const ACTION = 'messages.send';
const SECRET = { A: 'synthetic-outbound-token', B: 'synthetic-general-token' } as const;
const AGENTS = ['outbound', 'general', 'engineering'] as const;
type Agent = (typeof AGENTS)[number];

let project: SeededProject;
let connectorId = '';
const account = { A: '', B: '' };
const tokens = { outbound: '', general: '', engineering: '', admin: '', member: '' };
/** Agent name -> its service account, and -> its first session. */
const serviceAccountOf = new Map<string, string>();
const sessionOf = new Map<string, string>();
const sessions: string[] = [];

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`fixture missing: ${what}`);
  return value;
}
const sa = (agent: string) => must(serviceAccountOf.get(agent), `service account of ${agent}`);
/** The bearer of every request the upstream received. */
const upstreamBearers: string[] = [];
let stub: ReturnType<typeof Bun.serve> | null = null;
let egressAllowHosts: readonly string[] = [];

function request(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** One `/call` as `token`; `ran` is the account whose credential reached the upstream. */
async function call(token: string, selected?: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const before = upstreamBearers.length;
  const response = await request(
    'POST',
    `/v1/connectors/projects/${project.project_id}/call`,
    token,
    { connector: SLUG, action: ACTION, args: { to: 'synthetic@example.test' }, ...(selected ? { account: selected } : {}), ...extra },
    headers,
  );
  const body = (await response.json()) as { ok?: boolean; reason?: string; error?: string };
  const sent = upstreamBearers.slice(before);
  const ran = sent.length === 0 ? null : sent.map((bearer) => (bearer === SECRET.A ? 'A' : bearer === SECRET.B ? 'B' : bearer)).join(',');
  return { status: response.status, ok: body.ok === true, reason: body.reason ?? body.error ?? null, ran };
}

/** The account labels a principal lists for the connector (`kortix connectors accounts`). */
async function listed(token: string): Promise<string[]> {
  const response = await request('GET', `/v1/connectors/projects/${project.project_id}/connectors/${SLUG}/accounts`, token);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { accounts: Array<{ label: string }> };
  return body.accounts.map((row) => row.label).sort();
}

/** A live session of `agent` and its governed session token. */
async function agentToken(agent: string, createdBy: string = ADMIN): Promise<string> {
  const sessionId = await seedSession(project, createdBy);
  await db.update(projectSessions).set({ agentName: agent }).where(eq(projectSessions.sessionId, sessionId));
  // A session token holds only while its sandbox does.
  await db.insert(sessionSandboxes).values({
    sandboxId: crypto.randomUUID(),
    sessionId,
    accountId: project.account_id,
    projectId: project.project_id,
    status: 'active',
    externalId: `allowlist-${sessionId.slice(0, 8)}`,
  });
  sessions.push(sessionId);
  if (!sessionOf.has(agent)) sessionOf.set(agent, sessionId);
  const serviceAccountId =
    serviceAccountOf.get(agent) ??
    (await ensureAgentServiceAccount({ accountId: project.account_id, projectId: project.project_id, agentName: agent }));
  serviceAccountOf.set(agent, serviceAccountId);
  const token = await createAccountToken({
    accountId: project.account_id,
    userId: createdBy,
    projectId: project.project_id,
    sessionId,
    name: `${agent} session`,
    agentGrant: { agent, permissions: 'all', connectors: 'all', env: 'all' },
    serviceAccountId,
  });
  return token.secretKey;
}

/** The allowlist write: the same route `kortix access grant --connection` and Settings use. */
function grantAgent(token: string, agent: string, connectionId = account.A) {
  return request('POST', `/v1/workspaces/${project.project_id}/iam/assignments`, token, {
    principal_type: 'service_account',
    principal_id: sa(agent),
    role_key: 'agent-user',
    scope_type: 'project',
    scope_id: project.project_id,
    object_type: 'connection',
    object_id: connectionId,
  });
}

async function audienceGrants(connectionId: string) {
  return db
    .select({ assignmentId: roleAssignments.assignmentId, principalId: roleAssignments.principalId })
    .from(roleAssignments)
    .where(and(eq(roleAssignments.objectType, 'connection'), eq(roleAssignments.objectId, connectionId)));
}

async function clearAudience() {
  await db.delete(roleAssignments).where(and(eq(roleAssignments.objectType, 'connection'), inArray(roleAssignments.objectId, [account.A, account.B])));
  clearAuthorizeCaches();
}

async function allowOutboundOnA() {
  const response = await grantAgent(tokens.admin, 'outbound');
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  clearAuthorizeCaches();
}

beforeAll(async () => {
  localTestDatabaseUrl();
  egressAllowHosts = config.KORTIX_CONNECTOR_EGRESS_ALLOW_HOSTS;
  config.KORTIX_CONNECTOR_EGRESS_ALLOW_HOSTS = ['127.0.0.1', 'localhost'];
  stub = Bun.serve({
    port: 0,
    fetch(req) {
      upstreamBearers.push((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
      return Response.json({ id: 'msg_synthetic', ok: true });
    },
  });
  const stubBase = `http://127.0.0.1:${stub.port}`;

  project = await seedProject('connection-agent-allowlist');
  // No git read: the grant reconcile fails at once and keeps the stored grant.
  await db.update(projects).set({ repoUrl: 'file:///nonexistent/connection-agent-allowlist.git' }).where(eq(projects.projectId, project.project_id));
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: ADMIN, accountRole: 'owner' });
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId: MEMBER, accountRole: 'member' });
  await insertIntoView(db, projectMembers, { accountId: project.account_id, projectId: project.project_id, userId: MEMBER, projectRole: 'member' });

  const [connector] = await db
    .insert(connectors)
    .values({
      accountId: project.account_id,
      projectId: project.project_id,
      slug: SLUG,
      name: 'Mail',
      providerType: 'openapi',
      config: { base_url: stubBase, auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' } },
    })
    .returning({ connectorId: connectors.connectorId });
  connectorId = must(connector, 'connector row').connectorId;
  await db.insert(connectorActions).values({
    connectorId,
    path: ACTION,
    name: 'Send message',
    description: 'synthetic send',
    inputSchema: { type: 'object', properties: { to: { type: 'string' } } },
    risk: 'read',
    binding: { kind: 'openapi', method: 'POST', path: '/v1/messages', server: stubBase },
  });
  const rows = await db
    .insert(connectorConnections)
    .values([
      { accountId: project.account_id, projectId: project.project_id, connectorId, ownerType: 'project', ownerId: null, label: 'Outbound mailbox', isDefault: true, status: 'active' },
      { accountId: project.account_id, projectId: project.project_id, connectorId, ownerType: 'project', ownerId: null, label: 'General mailbox', isDefault: false, status: 'active' },
    ])
    .returning({ connectionId: connectorConnections.connectionId, label: connectorConnections.label });
  account.A = must(rows.find((row) => row.label === 'Outbound mailbox'), 'account A').connectionId;
  account.B = must(rows.find((row) => row.label === 'General mailbox'), 'account B').connectionId;
  for (const key of ['A', 'B'] as const) {
    await upsertConnectionCredential({ projectId: project.project_id, connectorId, connectionId: account[key], value: SECRET[key], createdBy: ADMIN });
  }

  for (const agent of AGENTS) tokens[agent] = await agentToken(agent);
  tokens.admin = (await createAccountToken({ accountId: project.account_id, userId: ADMIN, projectId: project.project_id, name: 'admin', agentGrant: null })).secretKey;
  tokens.member = (await createAccountToken({ accountId: project.account_id, userId: MEMBER, projectId: project.project_id, name: 'member', agentGrant: null })).secretKey;
  clearAuthorizeCaches();
});

afterAll(async () => {
  config.KORTIX_CONNECTOR_EGRESS_ALLOW_HOSTS = [...egressAllowHosts];
  stub?.stop(true);
  await db.delete(roleAssignments).where(eq(roleAssignments.accountId, project.account_id));
  await db.delete(accountTokens).where(eq(accountTokens.projectId, project.project_id));
  await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
  await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
  await db.update(projectSessions).set({ metadata: { deletedAt: 'cleanup' } }).where(inArray(projectSessions.sessionId, sessions));
  await db.delete(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, sessions));
  await db.delete(projectSessions).where(inArray(projectSessions.sessionId, sessions));
  await db.delete(serviceAccounts).where(eq(serviceAccounts.accountId, project.account_id));
  await deleteFromView(db, projectMembers, eq(projectMembers.projectId, project.project_id));
  await deleteFromView(db, accountMembers, eq(accountMembers.accountId, project.account_id));
  await removeSeeded([project]);
});

beforeEach(async () => {
  await db.update(connectorConnections).set({ status: 'active' }).where(eq(connectorConnections.connectorId, connectorId));
  await db.update(connectorConnections).set({ isDefault: true }).where(eq(connectorConnections.connectionId, account.A));
  await db.update(connectorConnections).set({ isDefault: false }).where(eq(connectorConnections.connectionId, account.B));
  await clearAudience();
});

describe('KRTX-5245: a shared account allowlisted to one agent — migrated PostgreSQL, real /call', () => {
  test('member and manager creation keep their distinct permission gates', async () => {
    const own = await request('POST', `/v1/workspaces/${project.project_id}/connections/me`, tokens.member, { connector_alias: SLUG, label: 'Member private' });
    expect(own.status).toBe(201);
    expect(await own.json()).toMatchObject({ owner_type: 'member', owner_id: MEMBER, connector_alias: SLUG });
    const shared = await request('POST', `/v1/workspaces/${project.project_id}/connections`, tokens.member, { connector_alias: SLUG, owner_type: 'project', label: 'Denied shared' });
    expect(shared.status).toBe(403);
    const missing = await request('POST', `/v1/workspaces/${project.project_id}/connections/me`, tokens.member, { connector_alias: 'absent_alias', label: 'Missing' });
    expect(missing.status).toBe(404);
  });

  test('unset allowlist: every agent runs as A and B, exactly as before', async () => {
    for (const agent of AGENTS) {
      expect({ agent, ...(await call(tokens[agent], 'Outbound mailbox')) }).toMatchObject({ agent, ok: true, ran: 'A' });
      expect({ agent, ...(await call(tokens[agent], account.B)) }).toMatchObject({ agent, ok: true, ran: 'B' });
      // A is the pinned default.
      expect({ agent, ...(await call(tokens[agent])) }).toMatchObject({ agent, ok: true, ran: 'A' });
    }
  });

  test('A allowlisted to `outbound`: outbound runs as A by label, id and default; still runs as B', async () => {
    await allowOutboundOnA();
    expect(await call(tokens.outbound, 'Outbound mailbox')).toMatchObject({ ok: true, ran: 'A' });
    expect(await call(tokens.outbound, account.A)).toMatchObject({ ok: true, ran: 'A' });
    expect(await call(tokens.outbound)).toMatchObject({ ok: true, ran: 'A' });
    expect(await call(tokens.outbound, 'General mailbox')).toMatchObject({ ok: true, ran: 'B' });
    expect(await listed(tokens.outbound)).toEqual(['General mailbox', 'Outbound mailbox']);
  });

  test('general and engineering are refused A by label, by id and by default; no upstream call carries A; B still works', async () => {
    await allowOutboundOnA();
    for (const agent of ['general', 'engineering'] as const) {
      for (const selected of ['Outbound mailbox', 'outbound MAILBOX', account.A]) {
        const denied = await call(tokens[agent], selected);
        expect({ agent, selected, ...denied }).toMatchObject({ agent, selected, ok: false, ran: null, reason: expect.stringContaining('connector_not_shared') });
        expect(denied.status).toBeGreaterThanOrEqual(400);
      }
      // A is the pinned default, but not theirs: the unnamed call runs as B.
      expect({ agent, ...(await call(tokens[agent])) }).toMatchObject({ agent, ok: true, ran: 'B' });
      expect({ agent, ...(await call(tokens[agent], 'General mailbox')) }).toMatchObject({ agent, ok: true, ran: 'B' });
      expect(await listed(tokens[agent])).toEqual(['General mailbox']);
    }
  });

  test('backend callers (sessionless, as trigger checks run): the agent is server-derived; a denied call never resolves A’s credential', async () => {
    await allowOutboundOnA();
    const { makeDbGatewayDeps } = await import('../connectors/db-deps-gateway');
    const { handleCall } = await import('../connectors/gateway');
    const runAs = async (agentPrincipal: { agentId: string; onBehalfOfUserId: null } | null, userId = ADMIN) => {
      const base = makeDbGatewayDeps({
        userId,
        accountId: project.account_id,
        projectId: project.project_id,
        sessionId: null,
        subject: { userId, groupIds: [] },
        agentGrant: null,
        requestedConnectorAccount: account.A,
        agentPrincipal,
      });
      const looked: Array<string | null> = [];
      const result = await handleCall(
        { ...base, resolveCredential: (connector, userId) => (looked.push(connector.connectionId ?? null), base.resolveCredential(connector, userId)) },
        { projectId: project.project_id, accountId: project.account_id, subject: { userId, groupIds: [] }, sessionId: null, connectorSlug: SLUG, actionPath: ACTION, args: {} },
      );
      return { status: result.status, looked };
    };
    expect(await runAs({ agentId: sa('outbound'), onBehalfOfUserId: null })).toEqual({ status: 'ok', looked: [account.A] });
    for (const [who, principal, userId] of [
      // An agent never borrows the owner behind it.
      ['general', { agentId: sa('general'), onBehalfOfUserId: null }, ADMIN],
      ['a plain member with no agent', null, MEMBER],
    ] as const) {
      expect({ who, ...(await runAs(principal, userId)) }).toEqual({ who, status: 'denied', looked: [] });
    }
  });

  test('a plain member outside the allowlist is refused A too; an owner reaches every shared account as a person (KRTX-5744)', async () => {
    await allowOutboundOnA();
    expect(await call(tokens.member, account.A)).toMatchObject({ ok: false, ran: null });
    expect(await call(tokens.member, account.B)).toMatchObject({ ok: true, ran: 'B' });
    expect(await call(tokens.admin, account.A)).toMatchObject({ ok: true, ran: 'A' });
    expect(await call(tokens.admin, account.B)).toMatchObject({ ok: true, ran: 'B' });
  });

  test('a caller cannot borrow the allowed agent: a foreign session header, an agent field or an agent name in the body change nothing', async () => {
    await allowOutboundOnA();
    const outboundSession = must(sessionOf.get('outbound'), 'outbound session');
    const spoofs: Array<[Record<string, string>, Record<string, unknown>]> = [
      [{ 'X-Kortix-Session-Id': outboundSession }, {}],
      [{ 'X-Kortix-Agent': 'outbound' }, { agent: 'outbound', agent_name: 'outbound', service_account_id: sa('outbound') }],
    ];
    for (const [headers, extra] of spoofs) {
      const spoofed = await call(tokens.general, account.A, headers, extra);
      expect({ headers, ...spoofed }).toMatchObject({ headers, ok: false, ran: null });
    }
  });

  test('only a caller holding connections.manage writes the allowlist: a plain member and a narrow agent get 403, nothing is stored', async () => {
    const narrow = await createAccountToken({
      accountId: project.account_id,
      userId: ADMIN,
      projectId: project.project_id,
      sessionId: must(sessionOf.get('general'), 'general session'),
      name: 'narrow general',
      agentGrant: { agent: 'general', permissions: ['project.connector.read', 'project.connector.write'], connectors: 'all', env: 'all' },
      serviceAccountId: sa('general'),
    });
    clearAuthorizeCaches();
    for (const [who, token, agent] of [
      ['member', tokens.member, 'general'],
      ['narrow agent grants itself', narrow.secretKey, 'general'],
    ] as const) {
      const response = await grantAgent(token, agent);
      expect({ who, status: response.status }).toEqual({ who, status: 403 });
    }
    expect(await audienceGrants(account.A)).toEqual([]);
    // Nothing was narrowed: general still runs as A.
    expect(await call(tokens.general, account.A)).toMatchObject({ ok: true, ran: 'A' });
  });

  test('the allowlist is persisted: a fresh session of each agent gets the same answer', async () => {
    await allowOutboundOnA();
    expect((await audienceGrants(account.A)).map((row) => row.principalId)).toEqual([sa('outbound')]);
    const fresh = { outbound: await agentToken('outbound'), general: await agentToken('general') };
    clearAuthorizeCaches();
    expect(await call(fresh.outbound, account.A)).toMatchObject({ ok: true, ran: 'A' });
    expect(await call(fresh.general, account.A)).toMatchObject({ ok: false, ran: null });
  });

  test('a renamed agent is a new identity: it is outside the allowlist until granted', async () => {
    await allowOutboundOnA();
    const renamed = await agentToken('outbound-v2');
    clearAuthorizeCaches();
    expect(await call(renamed, account.A)).toMatchObject({ ok: false, ran: null });
    expect(await call(renamed, account.B)).toMatchObject({ ok: true, ran: 'B' });
  });

  test("a deleted agent's grant reaches nobody: A stays closed, it never reopens to everyone", async () => {
    const doomed = await agentToken('campaigns');
    expect((await grantAgent(tokens.admin, 'campaigns')).status).toBeLessThan(300);
    clearAuthorizeCaches();
    expect(await call(doomed, account.A)).toMatchObject({ ok: true, ran: 'A' });
    await db.delete(accountTokens).where(eq(accountTokens.serviceAccountId, sa('campaigns')));
    await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, sa('campaigns')));
    clearAuthorizeCaches();
    expect((await audienceGrants(account.A)).length).toBe(1);
    for (const agent of AGENTS) {
      expect({ agent, ...(await call(tokens[agent], account.A)) }).toMatchObject({ agent, ok: false, ran: null });
    }
  });

  test('a revoked allowlisted account is refused even to its agent; the unnamed call falls to B', async () => {
    await allowOutboundOnA();
    await db.update(connectorConnections).set({ status: 'revoked' }).where(eq(connectorConnections.connectionId, account.A));
    expect(await call(tokens.outbound, account.A)).toMatchObject({ ok: false, ran: null });
    expect(await call(tokens.outbound)).toMatchObject({ ok: true, ran: 'B' });
  });

  test('ambiguous selection: with no default, outbound must name an account; A never makes general ambiguous', async () => {
    await allowOutboundOnA();
    await db.update(connectorConnections).set({ isDefault: false }).where(eq(connectorConnections.connectorId, connectorId));
    expect(await call(tokens.outbound)).toMatchObject({ ok: false, ran: null, reason: expect.stringContaining('account_required') });
    for (const agent of ['general', 'engineering'] as const) {
      expect({ agent, ...(await call(tokens[agent])) }).toMatchObject({ agent, ok: true, ran: 'B' });
    }
  });

  test('a grant to everyone keeps A open next to the allowlist; GET /connections names it (the CLI refuses on it), and revoking it isolates A', async () => {
    const everyone = await request('POST', `/v1/workspaces/${project.project_id}/iam/assignments`, tokens.admin, {
      principal_type: 'project',
      principal_id: project.project_id,
      role_key: 'agent-user',
      scope_type: 'project',
      scope_id: project.project_id,
      object_type: 'connection',
      object_id: account.A,
    });
    expect(everyone.status, await everyone.clone().text()).toBeLessThan(300);
    await allowOutboundOnA();
    expect(await call(tokens.general, account.A)).toMatchObject({ ok: true, ran: 'A' });

    const listing = await request('GET', `/v1/workspaces/${project.project_id}/connections`, tokens.admin);
    const { connections } = (await listing.json()) as {
      connections: Array<{ connection_id: string; shared_with?: Array<{ grant_id: string; principal_type: string }> }>;
    };
    const share = connections
      .find((connection) => connection.connection_id === account.A)
      ?.shared_with?.find((grant) => grant.principal_type === 'project');
    const revoked = await request('DELETE', `/v1/workspaces/${project.project_id}/iam/assignments/${must(share, 'the everyone grant').grant_id}`, tokens.admin);
    expect(revoked.status).toBeLessThan(300);
    clearAuthorizeCaches();
    expect(await call(tokens.general, account.A)).toMatchObject({ ok: false, ran: null });
    expect(await call(tokens.outbound, account.A)).toMatchObject({ ok: true, ran: 'A' });
  });

  test('revoking the last grant reopens A to every agent (unset behaviour)', async () => {
    await allowOutboundOnA();
    const [row] = await audienceGrants(account.A);
    const response = await request('DELETE', `/v1/workspaces/${project.project_id}/iam/assignments/${must(row, 'the outbound grant').assignmentId}`, tokens.admin);
    expect(response.status).toBeLessThan(300);
    clearAuthorizeCaches();
    expect(await call(tokens.general, account.A)).toMatchObject({ ok: true, ran: 'A' });
  });
});
