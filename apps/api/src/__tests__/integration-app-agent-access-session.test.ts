/**
 * Integration test (real local DB, the assembled API over HTTP): an agent
 * opens an App by its own access, never by the access of the person it acts
 * for.
 *
 *   - `POST .../apps/:appId/access-session` from a governed agent session
 *     signs the link for the agent (its service account), with its session
 *     token, and the App gate judges that agent again when the link is used.
 *   - A restricted App shared with the person and not in the agent's `apps`
 *     grant is not the agent's: 403 with the request to make.
 *   - An App the agent created (owned by its service account) is the agent's:
 *     it reads it; the person it acted for does not see a private one.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, appAccessGrants, apps, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

// Keep remote Git and session delivery inert, as the authorization matrix does.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the grant reconcile that reads Git.
const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application over HTTP.
const { app } = await import('../app');
const { authorizeAppRequest } = await import('../apps/public-proxy-access');

let workspace: SeededProject;
const PERSON = crypto.randomUUID();
const GRANTED = `granted-${crypto.randomUUID().slice(0, 8)}`;
const PERSONS = `persons-${crypto.randomUUID().slice(0, 8)}`;
let agentSa = '';
let agentToken = '';
let agentTokenId = '';
let personToken = '';
const appIds: Record<string, string> = {};

async function seedApp(slug: string, accessMode: string, createdBy: string): Promise<string> {
  const appId = crypto.randomUUID();
  await db.insert(apps).values({
    appId, accountId: workspace.account_id, projectId: workspace.project_id, slug, name: slug,
    routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode, createdBy,
  });
  return appId;
}

const call = (method: string, path: string, token: string) =>
  app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });

function accessPayload(url: string): Record<string, unknown> {
  const token = new URL(url).searchParams.get('__kortix_access') ?? '';
  return JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString());
}

beforeAll(async () => {
  workspace = await seedProject('app-agent-access-session');
  await db.execute(sql`insert into auth.users (id, email) values (${PERSON}::uuid, ${`${PERSON}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: workspace.account_id, userId: PERSON, accountRole: 'member' });
  personToken = (await createAccountToken({ accountId: workspace.account_id, userId: PERSON, name: 'person' })).secretKey;
  agentSa = await ensureAgentServiceAccount({ accountId: workspace.account_id, projectId: workspace.project_id, agentName: 'fixture-agent' });
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({
    sessionId, accountId: workspace.account_id, projectId: workspace.project_id, branchName: sessionId, createdBy: PERSON, status: 'running',
  });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: workspace.account_id, projectId: workspace.project_id, status: 'active' });
  const minted = await createAccountToken({
    accountId: workspace.account_id, projectId: workspace.project_id, userId: PERSON, sessionId, serviceAccountId: agentSa,
    onBehalfOfUserId: PERSON, name: 'agent session',
    agentGrant: { agent: 'fixture-agent', permissions: 'all', connectors: 'all', apps: [GRANTED] },
  });
  agentToken = minted.secretKey;
  agentTokenId = minted.tokenId;
  appIds.granted = await seedApp(GRANTED, 'restricted', crypto.randomUUID());
  appIds.persons = await seedApp(PERSONS, 'restricted', crypto.randomUUID());
  // The person may open PERSONS; the agent's grant does not name it.
  await db.insert(appAccessGrants).values({ appId: appIds.persons, principalType: 'member', principalId: PERSON });
  appIds.agentOwn = await seedApp(`own-${crypto.randomUUID().slice(0, 8)}`, 'private', agentSa);
});

afterAll(async () => {
  await removeSeeded([workspace]);
  await db.execute(sql`delete from auth.users where id = ${PERSON}::uuid`);
});

describe('an App access link from an agent session', () => {
  test('an App in its own grant: the link names the agent and carries its session token', async () => {
    const response = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.granted}/access-session`, agentToken);
    expect(response.status).toBe(200);
    const payload = accessPayload((await response.json()).url);
    expect(payload).toMatchObject({ kind: 'kortix', userId: agentSa, tid: agentTokenId });
    expect(payload.userId).not.toBe(PERSON);
  });

  test('the App gate redeems the agent link for the agent, then admits its cookie', async () => {
    const response = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.granted}/access-session`, agentToken);
    const link = new URL((await response.json()).url);
    const [row] = await db.select().from(apps).where(eq(apps.appId, appIds.granted));
    const gateRow = { ...row!, accessPasswordHash: null };
    const redeemed = await authorizeAppRequest(new Request(link), link, gateRow);
    expect(redeemed?.status).toBe(303);
    const cookie = redeemed!.headers.get('set-cookie')!.split(';')[0]!;
    const next = new URL('/', link.origin);
    expect(await authorizeAppRequest(new Request(next, { headers: { cookie } }), next, gateRow)).toBeNull();
  });

  test("an App shared with the person and not with the agent is not the agent's: 403 with the request to make", async () => {
    const asAgent = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.persons}/access-session`, agentToken);
    expect(asAgent.status).toBe(403);
    expect(await asAgent.json()).toMatchObject({
      code: 'agent_app_not_granted',
      request_access: { resource_type: 'app', resource_id: PERSONS, level: 'use' },
    });
    // The person still opens it with their own credential, signed for them.
    const asPerson = await call('POST', `/v1/projects/${workspace.project_id}/apps/${appIds.persons}/access-session`, personToken);
    expect(asPerson.status).toBe(200);
    expect(accessPayload((await asPerson.json()).url)).toMatchObject({ userId: PERSON });
  });
});

describe('an App the agent owns', () => {
  test('the agent reads its own private App; the person it acted for does not see it', async () => {
    expect((await call('GET', `/v1/projects/${workspace.project_id}/apps/${appIds.agentOwn}`, agentToken)).status).toBe(200);
    expect((await call('GET', `/v1/projects/${workspace.project_id}/apps/${appIds.agentOwn}`, personToken)).status).toBe(404);
  });
});
