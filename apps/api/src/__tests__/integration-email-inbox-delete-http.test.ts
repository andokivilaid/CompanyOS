import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { accountMembers, accounts, connectorConnections, connectors, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import {
  insertEmailInboxAccount,
  listEmailInboxAccounts,
  normalizeSenderPolicy,
  reserveEmailInbox,
  type EmailInboxAccount,
} from '../channels/install-store';
import { config } from '../config';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { app } from '../app';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, seedProject, type SeededProject } from './helpers/integration-fixtures';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const originalFetch = globalThis.fetch;
const seeded: SeededProject[] = [];
let upstream: LocalGitUpstream;
let providerStatus = 200;
let calls: Array<{ method: string; path: string; auth: string | null }> = [];

beforeAll(() => {
  localTestDatabaseUrl();
  config.RESEND_API_KEY = 're_test_fake';
  upstream = createLocalGitUpstream('email-disconnect', {
    'kortix.yaml': 'kortix_version: 3\n',
  });
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.resend.com') return originalFetch(input, init);
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, auth: new Headers(init?.headers).get('authorization') });
    return Response.json(providerStatus === 200 ? { deleted: true } : { message: 'Synthetic provider failure' }, { status: providerStatus });
  }, { preconnect: originalFetch.preconnect });
});

beforeEach(() => {
  calls = [];
  providerStatus = 200;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  for (const project of seeded) await db.delete(accounts).where(eq(accounts.accountId, project.account_id));
  upstream?.remove();
});

async function workspace() {
  const project = await seedProject('email-disconnect', { metadata: { experimental: { email_channel: true } } });
  seeded.push(project);
  await db.update(projects).set({ repoUrl: upstream.repoUrl, defaultBranch: 'main' }).where(eq(projects.projectId, project.project_id));
  const userId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { accountId: project.account_id, userId, accountRole: 'owner' });
  const token = (await createAccountToken({ accountId: project.account_id, userId, name: 'Email removal fixture' })).secretKey;
  const [connector] = await db.insert(connectors).values({
    accountId: project.account_id, projectId: project.project_id,
    slug: 'kortix_email', name: 'Email', providerType: 'channel', config: { platform: 'email' },
  }).returning();
  if (!connector) throw new Error('Email connector fixture missing');
  return { ...project, connectorId: connector.connectorId, token };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;
async function inbox(project: Workspace, overrides: Partial<{
  webhookId: string | null; createdByKortix: boolean; managed: boolean; apiKey: string | null;
}> = {}) {
  const inboxId = `inbox-${crypto.randomUUID()}`;
  await reserveEmailInbox({ projectId: project.project_id, inboxId, email: 'inbox@example.test', agentName: null });
  return insertEmailInboxAccount({
    accountId: project.account_id, projectId: project.project_id, connectorId: project.connectorId,
    ownerType: 'project', ownerId: null, inboxId, email: 'inbox@example.test', displayName: null,
    senderPolicy: normalizeSenderPolicy(null), agentName: null, managed: false, createdByKortix: true,
    webhookId: 'wh-shared', apiKey: 're_synthetic_own', webhookSecret: 'synthetic-signing-secret', createdBy: null,
    ...overrides,
  });
}

function remove(project: Workspace, account: EmailInboxAccount, legacy = false) {
  return app.request(`/v1/workspaces/${project.project_id}/channels/email/${legacy ? 'installation' : `inboxes/${account.connectionId}`}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${project.token}` },
  });
}

async function stored(account: EmailInboxAccount) {
  const [row] = await db.select({ status: connectorConnections.status }).from(connectorConnections)
    .where(eq(connectorConnections.connectionId, account.connectionId));
  return row?.status;
}

for (const legacy of [false, true]) {
  test(`${legacy ? 'default' : 'named'} HTTP removal retains the webhook used by a different project`, async () => {
    const first = await workspace();
    const sibling = await workspace();
    const removed = await inbox(first);
    const survivor = await inbox(sibling);
    // Real project-scoped query: the sibling is absent, not proof the hook is ours to delete.
    expect((await listEmailInboxAccounts(first.project_id)).map(a => a.connectionId)).toEqual([removed.connectionId]);
    expect((await listEmailInboxAccounts(sibling.project_id)).map(a => a.connectionId)).toEqual([survivor.connectionId]);
    const response = await remove(first, removed, legacy);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(legacy ? { status: 'disconnected' } : { status: 'deleted', inbox_deleted: true });
    expect(calls).toEqual([{ method: 'DELETE', path: `/inboxes/${removed.inboxId}`, auth: 'Bearer re_synthetic_own' }]);
    expect(await stored(removed)).toBeUndefined();
    expect(await listEmailInboxAccounts(first.project_id)).toEqual([]);
    expect(await stored(survivor)).toBe('active');
  });
}

for (const survivorHook of ['wh-shared', 'wh-unrelated', null]) {
  test(`named removal retains the hook with same-project survivor hook ${survivorHook}`, async () => {
    const project = await workspace();
    const removed = await inbox(project);
    const survivor = survivorHook === null ? null : await inbox(project, { webhookId: survivorHook });
    const response = await remove(project, removed);
    expect(response.status).toBe(200);
    expect(calls).toEqual([{ method: 'DELETE', path: `/inboxes/${removed.inboxId}`, auth: 'Bearer re_synthetic_own' }]);
    if (survivor) expect(await stored(removed)).toBe('revoked');
    else expect(await stored(removed)).toBeUndefined();
    expect((await listEmailInboxAccounts(project.project_id)).map(a => a.connectionId)).toEqual(survivor ? [survivor.connectionId] : []);
    if (survivor) expect(await stored(survivor)).toBe('active');
    // With no survivor this is the last local reference, not exclusive provider ownership.
  });
}

test('attached own-key inbox unlinks without deleting either inbox or shared webhook', async () => {
  const project = await workspace();
  const account = await inbox(project, { createdByKortix: false });
  const response = await remove(project, account);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: 'deleted', inbox_deleted: false });
  expect(calls).toEqual([]);
  expect(await stored(account)).toBeUndefined();
  expect(await listEmailInboxAccounts(project.project_id)).toEqual([]);
});

test('attached inbox with no registered webhook also unlinks without provider I/O', async () => {
  const project = await workspace();
  const account = await inbox(project, { createdByKortix: false, webhookId: null });
  expect((await remove(project, account)).status).toBe(200);
  expect(calls).toEqual([]);
  expect(await stored(account)).toBeUndefined();
  expect(await listEmailInboxAccounts(project.project_id)).toEqual([]);
});

test('managed inbox uses the managed key and retains the managed webhook', async () => {
  const project = await workspace();
  const account = await inbox(project, { managed: true, apiKey: null });
  expect((await remove(project, account)).status).toBe(200);
  expect(calls).toEqual([{ method: 'DELETE', path: `/inboxes/${account.inboxId}`, auth: 'Bearer re_test_fake' }]);
  expect(await stored(account)).toBeUndefined();
  expect(await listEmailInboxAccounts(project.project_id)).toEqual([]);
});

for (const status of [404, 500]) {
  test(`provider ${status} ${status === 404 ? 'allows unlinking' : 'keeps the active local install'}`, async () => {
    const project = await workspace();
    const account = await inbox(project);
    providerStatus = status;
    const response = await remove(project, account);
    expect(response.status).toBe(status === 404 ? 200 : 503);
    if (status === 500) {
      expect(response.headers.get('x-kortix-upstream-status')).toBe('502');
      expect(await response.json()).toMatchObject({ provider: 'resend', code: 'email_upstream_error', upstream_status: 500 });
    }
    expect(calls).toEqual([{ method: 'DELETE', path: `/inboxes/${account.inboxId}`, auth: 'Bearer re_synthetic_own' }]);
    if (status === 404) expect(await stored(account)).toBeUndefined();
    else expect(await stored(account)).toBe('active');
    expect((await listEmailInboxAccounts(project.project_id)).map(a => a.connectionId)).toEqual(status === 404 ? [] : [account.connectionId]);
  });
}
