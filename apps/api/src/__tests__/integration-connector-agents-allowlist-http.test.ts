/**
 * `GET /v1/connectors/projects/:id/connectors/:slug/agents` answers "which
 * agents can call this profile" with the account allowlist applied
 * (`kortix connectors agents <slug>` prints it). Before, it read only the
 * kortix.yaml grant: an agent granted the connector was listed as able to use
 * it while the only shared account was allowlisted to another agent
 * (`kortix connectors connections share <id> --agent <name>`, KRTX-5245).
 *
 * Real app, migrated PostgreSQL, a local git upstream with kortix.yaml:
 * agents `outbound` and `general` are granted `mail_reach`, `engineering` is
 * not. Accounts: A (shared, signed in), B (shared, signed in), C (shared, never
 * signed in), D (a member's private account).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { accountMembers, accountTokens, accounts, connectorConnections, connectors, projectMembers, projects, roleAssignments, serviceAccounts } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { upsertConnectionCredential } from '../connectors/credentials';
import { clearAuthorizeCaches } from '../iam/authorize';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { deleteFromView, insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl } from './helpers/integration-fixtures';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const SLUG = 'mail_reach';
const MANIFEST = `default_agent: general
project:
  name: connector-agents-allowlist
agents:
  outbound:
    connectors: [${SLUG}]
  general:
    connectors: [${SLUG}]
  engineering:
    connectors: []
connectors:
  - slug: ${SLUG}
    provider: mcp
    url: http://127.0.0.1:9/mcp
`;

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const account = { A: '', B: '', C: '', D: '' };
const serviceAccountOf = new Map<string, string>();
let connectorId = '';
let upstream: LocalGitUpstream;
let ownerToken = '';
let memberToken = '';

interface AgentsView {
  agents: Array<{ agent: string; granted: boolean; may_use: boolean; can_call: boolean; blocked_by: string | null; accounts: Array<{ connection_id: string; label: string; connected: boolean }> }>;
  accounts: Array<{ connection_id: string; label: string; connected: boolean; shared_with_everyone: boolean; allowed_agents: string[]; allowed_people: number; agents: string[] }>;
  private_accounts: number;
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`fixture missing: ${what}`);
  return value;
}

function request(method: string, path: string, token: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function agentsView(token = ownerToken): Promise<{ status: number; body: AgentsView }> {
  const response = await request('GET', `/v1/connectors/projects/${PROJECT}/connectors/${SLUG}/agents`, token);
  return { status: response.status, body: (await response.json()) as AgentsView };
}

/** The allowlist write `kortix connectors connections share --agent` sends. */
async function grant(connectionId: string, principal: { type: 'service_account' | 'project' | 'user'; id: string }) {
  const response = await request('POST', `/v1/workspaces/${PROJECT}/iam/assignments`, ownerToken, {
    principal_type: principal.type,
    principal_id: principal.id,
    role_key: 'agent-user',
    scope_type: 'project',
    scope_id: PROJECT,
    object_type: 'connection',
    object_id: connectionId,
  });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  clearAuthorizeCaches();
}

const shareWithAgent = (connectionId: string, agent: string) =>
  grant(connectionId, { type: 'service_account', id: must(serviceAccountOf.get(agent), `service account of ${agent}`) });

const agentRow = (view: AgentsView, agent: string) => must(view.agents.find((row) => row.agent === agent), `agent ${agent}`);
const accountRow = (view: AgentsView, id: string) => must(view.accounts.find((row) => row.connection_id === id), `account ${id}`);
const usable = (view: AgentsView, agent: string) => agentRow(view, agent).accounts.map((row) => row.connection_id).sort();

beforeAll(async () => {
  localTestDatabaseUrl();
  process.env.KORTIX_LOCAL_DEV = '1';
  upstream = createLocalGitUpstream('connector-agents-allowlist', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'connector-agents-allowlist' });
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner', isSuperAdmin: false },
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'connector-agents-allowlist', repoUrl: upstream.repoUrl });
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' },
  ]);
  const [connector] = await db
    .insert(connectors)
    .values({
      accountId: ACCOUNT,
      projectId: PROJECT,
      slug: SLUG,
      name: 'Mail',
      providerType: 'openapi',
      config: { base_url: 'http://127.0.0.1:9', auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' } },
    })
    .returning({ connectorId: connectors.connectorId });
  connectorId = must(connector, 'connector row').connectorId;
  const rows = await db
    .insert(connectorConnections)
    .values([
      { accountId: ACCOUNT, projectId: PROJECT, connectorId, ownerType: 'project', ownerId: null, label: 'Outbound mailbox', isDefault: true, status: 'active' },
      { accountId: ACCOUNT, projectId: PROJECT, connectorId, ownerType: 'project', ownerId: null, label: 'General mailbox', isDefault: false, status: 'active' },
      { accountId: ACCOUNT, projectId: PROJECT, connectorId, ownerType: 'project', ownerId: null, label: 'Unsigned mailbox', isDefault: false, status: 'active' },
      { accountId: ACCOUNT, projectId: PROJECT, connectorId, ownerType: 'member', ownerId: MEMBER, label: 'Private mailbox', isDefault: false, status: 'active' },
    ])
    .returning({ connectionId: connectorConnections.connectionId, label: connectorConnections.label });
  const idOf = (label: string) => must(rows.find((row) => row.label === label), label).connectionId;
  account.A = idOf('Outbound mailbox');
  account.B = idOf('General mailbox');
  account.C = idOf('Unsigned mailbox');
  account.D = idOf('Private mailbox');
  for (const [key, value] of [['A', 'synthetic-a'], ['B', 'synthetic-b'], ['D', 'synthetic-d']] as const) {
    await upsertConnectionCredential({ projectId: PROJECT, connectorId, connectionId: account[key], value, createdBy: OWNER });
  }
  for (const agent of ['outbound', 'general', 'engineering']) {
    serviceAccountOf.set(agent, await ensureAgentServiceAccount({ accountId: ACCOUNT, projectId: PROJECT, agentName: agent }));
  }
  ownerToken = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, projectId: PROJECT, name: 'owner', agentGrant: null })).secretKey;
  memberToken = (await createAccountToken({ accountId: ACCOUNT, userId: MEMBER, projectId: PROJECT, name: 'member', agentGrant: null })).secretKey;
});

afterAll(async () => {
  await db.delete(roleAssignments).where(eq(roleAssignments.accountId, ACCOUNT));
  await db.delete(accountTokens).where(eq(accountTokens.accountId, ACCOUNT));
  await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
  await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
  await db.delete(serviceAccounts).where(eq(serviceAccounts.accountId, ACCOUNT));
  await deleteFromView(db, projectMembers, eq(projectMembers.projectId, PROJECT));
  await deleteFromView(db, accountMembers, eq(accountMembers.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  upstream.remove();
});

beforeEach(async () => {
  await db.update(connectorConnections).set({ status: 'active' }).where(eq(connectorConnections.connectorId, connectorId));
  await db
    .delete(roleAssignments)
    .where(and(eq(roleAssignments.objectType, 'connection'), inArray(roleAssignments.objectId, [account.A, account.B, account.C, account.D])));
  clearAuthorizeCaches();
});

describe('connector agents read model: the account allowlist decides who can call', () => {
  test('no allowlist: every granted agent can call through the signed-in shared accounts; the grant fields are unchanged', async () => {
    const { status, body } = await agentsView();
    expect(status).toBe(200);
    expect(agentRow(body, 'outbound')).toMatchObject({ granted: true, may_use: true, can_call: true, blocked_by: null });
    expect(agentRow(body, 'general')).toMatchObject({ granted: true, can_call: true, blocked_by: null });
    expect(agentRow(body, 'engineering')).toMatchObject({ granted: false, may_use: false, can_call: false, blocked_by: 'not_granted', accounts: [] });
    // C is open too, so it is listed as usable, marked not signed in.
    expect(usable(body, 'general')).toEqual([account.A, account.B, account.C].sort());
    expect(agentRow(body, 'general').accounts.find((row) => row.connection_id === account.C)?.connected).toBe(false);
    expect(accountRow(body, account.A)).toMatchObject({ shared_with_everyone: true, allowed_agents: [], connected: true, agents: ['general', 'outbound'] });
    // The private account is counted, never credited to an agent.
    expect(body.accounts.map((row) => row.connection_id)).not.toContain(account.D);
    expect(body.private_accounts).toBe(1);
  });

  test('A allowlisted to outbound and B revoked: only outbound can call; general is granted but refused (no_account)', async () => {
    await shareWithAgent(account.A, 'outbound');
    await db.update(connectorConnections).set({ status: 'revoked' }).where(inArray(connectorConnections.connectionId, [account.B, account.C]));
    const { body } = await agentsView();
    expect(agentRow(body, 'outbound')).toMatchObject({ granted: true, can_call: true, accounts: [{ connection_id: account.A, label: 'Outbound mailbox', connected: true }] });
    expect(agentRow(body, 'general')).toMatchObject({ granted: true, may_use: false, can_call: false, blocked_by: 'no_account', accounts: [] });
    expect(body.accounts).toEqual([
      expect.objectContaining({ connection_id: account.A, shared_with_everyone: false, allowed_agents: ['outbound'], allowed_people: 0, agents: ['outbound'] }),
    ]);
  });

  test('A allowlisted to outbound, B open: general still calls through B only', async () => {
    await shareWithAgent(account.A, 'outbound');
    const { body } = await agentsView();
    expect(usable(body, 'outbound')).toEqual([account.A, account.B, account.C].sort());
    expect(usable(body, 'general')).toEqual([account.B, account.C].sort());
    expect(agentRow(body, 'general')).toMatchObject({ can_call: true, blocked_by: null });
    expect(accountRow(body, account.B)).toMatchObject({ shared_with_everyone: true, agents: ['general', 'outbound'] });
  });

  test('the only account an agent may use is not signed in: it cannot call (not_signed_in), and the account still names it', async () => {
    await shareWithAgent(account.C, 'general');
    await db.update(connectorConnections).set({ status: 'revoked' }).where(inArray(connectorConnections.connectionId, [account.A, account.B]));
    const { body } = await agentsView();
    expect(agentRow(body, 'general')).toMatchObject({ may_use: true, can_call: false, blocked_by: 'not_signed_in', accounts: [{ connection_id: account.C, connected: false }] });
    expect(agentRow(body, 'outbound')).toMatchObject({ can_call: false, blocked_by: 'no_account' });
    expect(accountRow(body, account.C)).toMatchObject({ connected: false, allowed_agents: ['general'], agents: ['general'] });
  });

  test('an allowlist that names only a person: no agent may use it in every session; the person grant is counted', async () => {
    await grant(account.A, { type: 'user', id: MEMBER });
    const { body } = await agentsView();
    expect(accountRow(body, account.A)).toMatchObject({ shared_with_everyone: false, allowed_agents: [], allowed_people: 1, agents: [] });
    expect(usable(body, 'outbound')).toEqual([account.B, account.C].sort());
  });

  test('a grant to everyone next to an agent grant keeps the account open to every granted agent', async () => {
    await grant(account.A, { type: 'project', id: PROJECT });
    await shareWithAgent(account.A, 'outbound');
    const { body } = await agentsView();
    expect(accountRow(body, account.A)).toMatchObject({ shared_with_everyone: true, allowed_agents: [], agents: ['general', 'outbound'] });
  });

  test('a plain member cannot read the model', async () => {
    expect((await agentsView(memberToken)).status).toBe(403);
  });
});
