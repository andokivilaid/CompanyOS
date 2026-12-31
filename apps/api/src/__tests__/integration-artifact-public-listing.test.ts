/**
 * Integration test (real local DB, real routes, fake storage): a public link
 * is not a listing. Another member opens a public artifact by id and by its
 * link, but the artifact list shows it to them only once it is filed in a
 * Library folder (or they pinned it). Direct shares and `project` artifacts
 * list as before; a folder never lists what the member may not view.
 *
 * The rows are inserted directly, as artifacts made public before this rule.
 * Storage is faked at the volumes module; routes, grants and the DB are real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, artifacts, projectMembers, projectSessions, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  listVolumeFiles: async () => [],
  listVolumeCommits: async () => [],
  readVolumeFile: async () => new Response('<title>Report</title>', { headers: { 'content-type': 'text/html' } }),
}));
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const metadata = { experimental: { drives: true, artifacts: true } };
const minted: string[] = [];
const keys: Record<string, string> = {};
const ids = { publicOnly: crypto.randomUUID(), direct: crypto.randomUUID(), workspace: crypto.randomUUID(), privateFiled: crypto.randomUUID() };
let folder = '';

async function req(as: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/v1/workspaces/${PROJECT}${path}`, {
    method,
    headers: { Authorization: `Bearer ${keys[as]}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json: { artifacts: Array<{ artifact_id: string; created_by_session_title: string | null }>; folder_id: string } = await res.json();
  return { status: res.status, body: json };
}

/** The artifact ids the member's list returns for `query`. */
async function memberLists(query = ''): Promise<string[]> {
  const res = await req(MEMBER, 'GET', `/artifacts${query}`);
  expect(res.status).toBe(200);
  return res.body.artifacts.map((a) => a.artifact_id);
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'artifact-public-listing' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'Listing test', repoUrl: 'https://example.test/l.git', metadata });
  for (const user of [OWNER, MEMBER]) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${user}::uuid, ${`${user.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
    await insertIntoView(db, accountMembers, [{ userId: user, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false }]);
    await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: user, projectRole: 'member' as const }]);
    const token = await createAccountToken({ accountId: ACCOUNT, userId: user, projectId: PROJECT, name: 'artifact-public-listing' });
    minted.push(token.tokenId);
    keys[user] = token.secretKey;
  }
  const { driveId } = await ensureProjectDrive(ACCOUNT, PROJECT);
  const base = { projectId: PROJECT, accountId: ACCOUNT, driveId, folder: true, createdByUserId: OWNER, entry: 'index.html', type: 'html' };
  await db.insert(artifacts).values([
    { ...base, artifactId: ids.publicOnly, root: '/Users/o/Artifacts/report', title: 'Quarterly report', visibility: 'public' },
    { ...base, artifactId: ids.direct, root: '/Users/o/Artifacts/direct', title: 'Direct', visibility: 'private', sharedWithUserIds: [MEMBER] },
    { ...base, artifactId: ids.workspace, root: '/Users/o/Artifacts/team', title: 'Team', visibility: 'project' },
    { ...base, artifactId: ids.privateFiled, root: '/Users/o/Artifacts/secret', title: 'Secret', visibility: 'private' },
  ]);
  const created = await req(OWNER, 'POST', '/artifacts/folders', { name: 'Shared reports' });
  expect(created.status).toBe(201);
  folder = created.body.folder_id;
  expect((await req(OWNER, 'PATCH', `/artifacts/${ids.privateFiled}`, { folder_id: folder })).status).toBe(200);
});

afterAll(async () => {
  for (const tokenId of minted) await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  await db.execute(sql`delete from kortix.role_assignments where account_id = ${ACCOUNT}::uuid`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id in (${OWNER}::uuid, ${MEMBER}::uuid)`);
});

describe('a public link is not a listing', () => {
  test("another member opens a public-only artifact by id and link, but no list shows it; its creator's does", async () => {
    for (const query of ['', '?scope=shared', '?q=Quarterly', '?folder_id=root']) {
      expect(await memberLists(query)).not.toContain(ids.publicOnly);
    }
    expect((await req(MEMBER, 'GET', `/artifacts/${ids.publicOnly}`)).status).toBe(200);
    const link = await app.request(`/v1/artifacts/p/${ids.publicOnly}/`);
    expect(link.status).toBe(200);
    expect((await req(OWNER, 'GET', '/artifacts?scope=mine')).body.artifacts.map((a) => a.artifact_id)).toContain(ids.publicOnly);
  });

  test('a direct share lists under Shared with you; a project artifact lists for every member', async () => {
    const shared = await memberLists('?scope=shared');
    expect(shared).toContain(ids.direct);
    expect(shared).toContain(ids.workspace);
  });

  test('filed in a folder, the public artifact lists for the member; a private one in that folder stays unlisted and 404', async () => {
    expect((await req(OWNER, 'PATCH', `/artifacts/${ids.publicOnly}`, { folder_id: folder })).status).toBe(200);
    for (const query of ['', '?scope=shared', `?folder_id=${folder}`]) {
      const listed = await memberLists(query);
      expect(listed).toContain(ids.publicOnly);
      expect(listed).not.toContain(ids.privateFiled);
    }
    expect((await req(MEMBER, 'GET', `/artifacts/${ids.privateFiled}`)).status).toBe(404);
  });

  test('out of the folder it is unlisted again, and its public link is unchanged', async () => {
    expect((await req(OWNER, 'PATCH', `/artifacts/${ids.publicOnly}`, { folder_id: null })).status).toBe(200);
    expect(await memberLists()).not.toContain(ids.publicOnly);
    const [row] = await db.select({ visibility: artifacts.visibility }).from(artifacts).where(eq(artifacts.artifactId, ids.publicOnly));
    expect(row!.visibility).toBe('public');
    expect((await app.request(`/v1/artifacts/p/${ids.publicOnly}/`)).status).toBe(200);
  });

  test("the member's own pin lists it for them under Pinned", async () => {
    expect((await req(MEMBER, 'PUT', `/artifacts/${ids.publicOnly}/pin`)).status).toBe(200);
    expect(await memberLists('?scope=pinned')).toContain(ids.publicOnly);
    expect((await req(MEMBER, 'DELETE', `/artifacts/${ids.publicOnly}/pin`)).status).toBe(200);
    expect(await memberLists()).not.toContain(ids.publicOnly);
  });
});

describe('the title of the session that made an artifact', () => {
  test('its owner reads it; a member who may not open that private session lists the artifact without the title', async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId, baseRef: 'main', createdBy: OWNER,
      visibility: 'private', metadata: { name: 'Hero variants' },
    });
    await db.update(artifacts).set({ createdBySessionId: sessionId }).where(eq(artifacts.artifactId, ids.workspace));
    const title = async (as: string, id: string) =>
      (await req(as, 'GET', '/artifacts')).body.artifacts.find((a) => a.artifact_id === id)?.created_by_session_title;
    expect(await title(OWNER, ids.workspace)).toBe('Hero variants');
    expect(await title(MEMBER, ids.workspace)).toBeNull();
    // No session made this one.
    expect(await title(OWNER, ids.direct)).toBeNull();
  });
});
