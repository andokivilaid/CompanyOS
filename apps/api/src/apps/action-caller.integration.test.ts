import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, apps, createDb, projects, type Database } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { insertIntoView } from '../__tests__/helpers/compat-views';
import { appActionCallerHeaders } from './action-caller';
import { APP_VIEWER_HEADER, appViewerSecret, verifyAppViewerContext } from './viewer';

const CONFIRMATION = 'I_UNDERSTAND_THIS_DELETES_TEST_DATA';
const HAS_CONFIRMED_TEST_DB = Boolean(
  process.env.TEST_DATABASE_URL &&
    process.env.KORTIX_TEST_DB_CONFIRM === CONFIRMATION &&
    process.env.INTERNAL_KORTIX_ENV !== 'prod',
);
const describeWithDb = HAS_CONFIRMED_TEST_DB ? describe : describe.skip;

const ACCOUNT_ID = '00000000-0000-4000-a000-00000000c201';
const PROJECT_ID = '00000000-0000-4000-a000-00000000c202';
const APP_ID = '00000000-0000-4000-a000-00000000c203';
const PERSON_ID = '00000000-0000-4000-a000-00000000c204';
const OUTSIDER_ID = '00000000-0000-4000-a000-00000000c205';
const SLUG = 'sales';

let integrationDb: Database | null = null;
function testDb(): Database {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required');
  if (!integrationDb) integrationDb = createDb(url, { max: 4 });
  return integrationDb;
}

async function cleanup(): Promise<void> {
  const database = testDb();
  await database.delete(apps).where(eq(apps.projectId, PROJECT_ID));
  await database.delete(projects).where(eq(projects.projectId, PROJECT_ID));
  await database.delete(accounts).where(eq(accounts.accountId, ACCOUNT_ID));
  await database.execute(sql`delete from auth.users where id in (${PERSON_ID}::uuid, ${OUTSIDER_ID}::uuid)`);
}

async function seed(accessMode: 'project' | 'private' | 'off-viewer' = 'project') {
  const database = testDb();
  await database.insert(accounts).values({ accountId: ACCOUNT_ID, name: 'App action caller test' });
  await database.insert(projects).values({
    projectId: PROJECT_ID, accountId: ACCOUNT_ID, name: 'App action caller test', repoUrl: 'https://example.test/action-caller.git',
  });
  for (const id of [PERSON_ID, OUTSIDER_ID]) {
    await database.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${id}::uuid, ${`caller-${id.slice(-4)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  }
  await insertIntoView(database, accountMembers, { accountId: ACCOUNT_ID, userId: PERSON_ID, accountRole: 'member' });
  invalidateIamCacheForUser(PERSON_ID);
  await database.insert(apps).values({
    appId: APP_ID, accountId: ACCOUNT_ID, projectId: PROJECT_ID, slug: SLUG, name: 'Sales', routeKey: 'cccccccccccccc01',
    createdBy: PERSON_ID,
    accessMode: accessMode === 'private' ? 'private' : 'project',
    ...(accessMode === 'off-viewer' ? { viewerTokenScope: 'off' } : {}),
  });
}

async function agentToken(onBehalfOfUserId: string | null, launcher = PERSON_ID) {
  const serviceAccountId = await ensureAgentServiceAccount({ accountId: ACCOUNT_ID, projectId: PROJECT_ID, agentName: 'outreach' });
  const sessionId = crypto.randomUUID();
  const { tokenId } = await createAccountToken({
    accountId: ACCOUNT_ID, projectId: PROJECT_ID, userId: launcher, sessionId, serviceAccountId,
    onBehalfOfUserId, name: 'outreach session', agentGrant: { agent: 'outreach', permissions: 'all', connectors: 'all' },
  });
  return { tokenId, sessionId, serviceAccountId };
}

function viewerOf(headers: Record<string, string>) {
  const verified = verifyAppViewerContext(headers[APP_VIEWER_HEADER], appViewerSecret(APP_ID));
  if (!verified.ok) throw new Error(`no signed viewer: ${verified.reason}`);
  return verified.viewer;
}

describeWithDb('an App action names its caller — real PostgreSQL', () => {
  beforeEach(async () => {
    await cleanup();
  });
  afterEach(cleanup);

  test("a person's own call: the person, no agent", async () => {
    await seed();
    const viewer = viewerOf(await appActionCallerHeaders({ projectId: PROJECT_ID, app: SLUG, userId: PERSON_ID }));
    expect(viewer).toMatchObject({ userId: PERSON_ID, role: 'member', appId: APP_ID });
    expect(viewer.agent).toBeUndefined();
  });

  test('an agent a person prompted: the agent itself, with who asked as on_behalf_of', async () => {
    await seed();
    const { tokenId, sessionId, serviceAccountId } = await agentToken(PERSON_ID);
    const viewer = viewerOf(await appActionCallerHeaders({ projectId: PROJECT_ID, app: SLUG, userId: PERSON_ID, tokenId }));
    expect(viewer).toMatchObject({ userId: serviceAccountId, email: null, role: null, groupIds: [] });
    expect(viewer.agent).toEqual({ serviceAccountId, name: 'outreach', sessionId, onBehalfOfUserId: PERSON_ID });
  });

  test('the run of an approved held call carries who approved it', async () => {
    await seed();
    const { tokenId } = await agentToken(PERSON_ID);
    const approval = { executionId: crypto.randomUUID(), approvedBy: PERSON_ID };
    const viewer = viewerOf(await appActionCallerHeaders({ projectId: PROJECT_ID, app: SLUG, userId: PERSON_ID, tokenId, approval }));
    expect(viewer.approval).toEqual(approval);
  });

  test('an unattended run: the agent alone, no profile', async () => {
    await seed();
    const { tokenId, serviceAccountId } = await agentToken(null);
    const viewer = viewerOf(await appActionCallerHeaders({ projectId: PROJECT_ID, app: SLUG, userId: PERSON_ID, tokenId }));
    expect(viewer).toMatchObject({ userId: serviceAccountId, email: null, role: null, groupIds: [] });
    expect(viewer.agent?.name).toBe('outreach');
  });

  test('a person who may not open the App is never named either: the agent itself', async () => {
    await seed('private');
    const { tokenId, serviceAccountId } = await agentToken(OUTSIDER_ID, OUTSIDER_ID);
    const viewer = viewerOf(await appActionCallerHeaders({ projectId: PROJECT_ID, app: SLUG, userId: OUTSIDER_ID, tokenId }));
    expect(viewer.userId).toBe(serviceAccountId);
    expect(viewer.email).toBeNull();
  });

  test('an App whose viewer is off gets no header; an unknown App gets none', async () => {
    await seed('off-viewer');
    expect(await appActionCallerHeaders({ projectId: PROJECT_ID, app: SLUG, userId: PERSON_ID })).toEqual({});
    expect(await appActionCallerHeaders({ projectId: PROJECT_ID, app: 'no-such-app', userId: PERSON_ID })).toEqual({});
  });
});
