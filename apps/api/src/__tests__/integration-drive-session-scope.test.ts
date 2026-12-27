/**
 * Integration test (real local DB, real routes): a session token on
 * /v1/drives (`kortix drive`) outside its person's own private session
 * reaches exactly the folders the session mounts, at the mount's level.
 *
 *   - A scheduled run of an agent reads the folders added to the agent,
 *     writes the ones added with write, and is refused anywhere else with a
 *     message that names the agent and the fix.
 *   - It never reaches its person's folders or an admin's reach, cannot
 *     change sharing, and cannot delete a shared folder.
 *   - The person's own private session keeps the person's access.
 *   - With `path_access` on, a folder shared with its person still never
 *     reaches a scheduled run (decision AD12); no session shares or unshares
 *     a Files folder, its person's own folder included (AD57); and a session
 *     that may write a folder neither deletes nor moves a folder in it that a
 *     person shared with another.
 *
 * Storage is faked at the volumes module (the only module that talks to it);
 * routes, authorization, grants and the DB are real.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accounts, projectSessions, projects, roleAssignments, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const writes: string[] = [];

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 8,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => {
    writes.push(path);
    return { path, size: body.byteLength };
  },
  readVolumeFile: async (_v: string, path: string) => new Response(`content of ${path}`, { status: 200 }),
  listVolumeFiles: async () => [],
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => ({ path, type: 'dir', size: 0, mtime: 1 }),
  removeVolumeFile: async (_v: string, path: string) => {
    writes.push(`rm ${path}`);
  },
  moveVolumeFile: async (_v: string, from: string, to: string) => {
    writes.push(`mv ${from} ${to}`);
  },
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, openVolumeFor, setFolderGrant } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const ANALYST = crypto.randomUUID();
const SCHEDULED = crypto.randomUUID();
const PRIVATE = crypto.randomUUID();
/** Somebody a person shared a folder with. */
const SYNTHETIC_PEER = crypto.randomUUID();

const FEEDBACK = '/Company/Customer feedback';
const REPORTS = '/Company/Reports/Customer feedback';
const OTHER = '/Company/Finance';

let driveId = '';
const tokens: Record<string, string> = {};

async function session(sessionId: string, facts: { origin: 'schedule' | 'user'; visibility: 'private' | 'project' }) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    createdBy: OWNER,
    visibility: facts.visibility,
    origin: facts.origin,
    agentName: 'feedback-analyst',
  });
  // A session token is active only while its session has a live sandbox.
  await db.insert(sessionSandboxes).values({
    sandboxId: sessionId,
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    provider: 'platinum',
    externalId: `box-${sessionId.slice(0, 8)}`,
    status: 'active',
    config: {},
    metadata: {},
  });
  tokens[sessionId] = (
    await createAccountToken({ accountId: ACCOUNT, userId: OWNER, projectId: PROJECT, sessionId, name: `drive-scope-${sessionId.slice(0, 8)}` })
  ).secretKey;
}

const as = (sessionId: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${tokens[sessionId]}` } });
const content = (path: string) => `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`;
const put = (sessionId: string, path: string) => as(sessionId, content(path), { method: 'PUT', body: 'x' });
const body = async (res: Response) => (await res.json()) as { code?: string; message?: string };

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'drive-scope' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'drive-scope',
    repoUrl: 'https://example.test/drive-scope.git',
    metadata: { experimental: { volumes: true, shared_drives: true } },
  });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  await insertIntoView(db, accountMembers, { userId: SYNTHETIC_PEER, accountId: ACCOUNT, accountRole: 'member' });
  await db.insert(serviceAccounts).values({
    serviceAccountId: ANALYST,
    accountId: ACCOUNT,
    projectId: PROJECT,
    agentName: 'feedback-analyst',
    name: 'feedback-analyst',
    secretHash: `drive-scope-${ANALYST}`,
    publicPrefix: 'kortix_sa_scope',
  });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  await setFolderGrant({ drive, path: FEEDBACK, principal: { type: 'agent', id: ANALYST }, level: 'read', grantedBy: OWNER });
  await setFolderGrant({ drive, path: REPORTS, principal: { type: 'agent', id: ANALYST }, level: 'write', grantedBy: OWNER });
  await session(SCHEDULED, { origin: 'schedule', visibility: 'private' });
  await session(PRIVATE, { origin: 'user', visibility: 'private' });
  tokens.person = (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'drive-scope-person' })).secretKey;
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('a scheduled run reaches the folders added to its agent', () => {
  test('lists them as its Drives, with no folder of its person', async () => {
    const res = await as(SCHEDULED, `/v1/drives?projectId=${PROJECT}`);
    expect(res.status).toBe(200);
    const [drive] = ((await res.json()) as { drives: Array<{ personalFolder: string | null; sharedWithMe: Array<{ path: string; access: string }> }> }).drives;
    expect(drive!.personalFolder).toBeNull();
    expect(drive!.sharedWithMe).toEqual([
      { path: FEEDBACK, access: 'read' },
      { path: REPORTS, access: 'write' },
    ]);
  });

  test('reads a read folder and writes a write folder', async () => {
    const read = await as(SCHEDULED, content(`${FEEDBACK}/week-47.md`));
    expect(read.status).toBe(200);
    expect(await read.text()).toBe(`content of ${FEEDBACK}/week-47.md`);
    writes.length = 0;
    const written = await put(SCHEDULED, `${REPORTS}/week-47.md`);
    expect(written.status).toBe(200);
    expect(writes).toEqual([`${REPORTS}/week-47.md`]);
  });

  test('a write to a read folder answers 403 and names the fix', async () => {
    writes.length = 0;
    const res = await put(SCHEDULED, `${FEEDBACK}/notes.md`);
    expect(res.status).toBe(403);
    const b = await body(res);
    expect(b.code).toBe('folder_read_only_for_agent');
    expect(b.message).toContain('kortix drive share <folder> --agent feedback-analyst --write');
    expect(writes).toEqual([]);
  });

  test('a folder not added to the agent answers 404, the same for one that does not exist', async () => {
    for (const path of [`${OTHER}/q3.md`, '/Nowhere/at/all.md', '/Users/anyone/notes.md']) {
      const res = await as(SCHEDULED, content(path));
      expect(res.status).toBe(404);
      const b = await body(res);
      expect(b.code).toBe('folder_not_granted_to_agent');
      expect(b.message).toContain('agent "feedback-analyst"');
    }
  });

  test('cannot change sharing or delete a shared folder', async () => {
    const share = await as(SCHEDULED, `/v1/drives/${driveId}/access`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: FEEDBACK, principalType: 'agent', principalId: 'feedback-analyst', level: 'write' }),
    });
    expect(share.status).toBe(403);
    expect((await body(share)).code).toBe('session_cannot_share');
    writes.length = 0;
    const rm = await as(SCHEDULED, `/v1/drives/${driveId}/files?path=${encodeURIComponent(REPORTS)}&recursive=true`, { method: 'DELETE' });
    expect(rm.status).toBe(403);
    expect(writes).toEqual([]);
  });

  test('a listing reads its drive, session, grants and project row once for the plan, not once per question', async () => {
    const list = () => as(SCHEDULED, `/v1/drives/${driveId}/files?path=${encodeURIComponent('/Company')}`);
    await list();
    const res = await list();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entries: Array<{ path: string }> }).entries.map((e) => e.path).sort()).toEqual([FEEDBACK, '/Company/Reports']);
    const statements = Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1]);
    expect(statements).toBeGreaterThan(0);
    // Measured on this fixture (2026-12-23): 28 before, 20 after.
    expect(statements).toBeLessThanOrEqual(22);
  });

  test('the access listing shows the stored grants only', async () => {
    const res = await as(SCHEDULED, `/v1/drives/${driveId}/access?path=${encodeURIComponent(REPORTS)}`);
    expect(res.status).toBe(200);
    const grants = ((await res.json()) as { grants: Array<{ principalId: string; grantId: string }> }).grants;
    expect(grants.map((g) => g.principalId)).toEqual([ANALYST]);
    expect(grants.every((g) => typeof g.grantId === 'string')).toBe(true);
  });
});

describe("the person's own private session keeps the person's access", () => {
  test('a project owner reads and writes a folder not added to the agent', async () => {
    const read = await as(PRIVATE, content(`${OTHER}/q3.md`));
    expect(read.status).toBe(200);
    const written = await put(PRIVATE, `${OTHER}/q3.md`);
    expect(written.status).toBe(200);
  });

  test('a listing takes the project row and the session from the request, and reads neither again', async () => {
    const list = () => as(PRIVATE, `/v1/drives/${driveId}/files?path=${encodeURIComponent('/Company')}`);
    await list();
    const res = await list();
    expect(res.status).toBe(200);
    const statements = Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1]);
    expect(statements).toBeGreaterThan(0);
    // Measured on this fixture (2026-12-23): 29 before, 26 after.
    expect(statements).toBeLessThanOrEqual(27);
  });
});

// Drive-style Access Plan A2.6 and AD12: with `path_access` on, a folder
// shared with a person counts for the person, never for a session.
describe('path_access on: a scheduled run still reaches only the folders added to its agent', () => {
  test('a share with its person is not among its Drives and answers 404, exactly as with the flag off', async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const grantId = await setFolderGrant({ drive, path: OTHER, principal: { type: 'user', id: OWNER }, level: 'write', grantedBy: OWNER, source: 'manual' });
    const answers: Record<'off' | 'on', unknown[]> = { off: [], on: [] };
    try {
      for (const flag of ['off', 'on'] as const) {
        await db
          .update(projects)
          .set({ metadata: { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: flag === 'on' } } })
          .where(eq(projects.projectId, PROJECT));
        const listed = await as(SCHEDULED, `/v1/drives?projectId=${PROJECT}`);
        const [d] = ((await listed.json()) as { drives: Array<{ sharedWithMe: Array<{ path: string; access: string }> }> }).drives;
        const read = await as(SCHEDULED, content(`${OTHER}/q3.md`));
        answers[flag].push(d!.sharedWithMe, read.status, (await body(read)).code);
      }
      expect(answers.on).toEqual(answers.off);
      expect(answers.on).toEqual([
        [
          { path: FEEDBACK, access: 'read' },
          { path: REPORTS, access: 'write' },
        ],
        404,
        'folder_not_granted_to_agent',
      ]);
    } finally {
      await db.update(projects).set({ metadata: { experimental: { volumes: true, shared_drives: true } } }).where(eq(projects.projectId, PROJECT));
      await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, grantId));
    }
  });
});

// The session sees its person's own folder at `manage` and its agent's folders
// at the level shared. Neither makes a session one that shares.
describe('path_access on: a session changes no sharing of Files', () => {
  const flagged = (on: boolean) =>
    db
      .update(projects)
      .set({ metadata: { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: on } } })
      .where(eq(projects.projectId, PROJECT));
  const restore = () => db.update(projects).set({ metadata: { experimental: { volumes: true, shared_drives: true } } }).where(eq(projects.projectId, PROJECT));
  const share = (who: string, path: string) =>
    as(who, `/v1/drives/${driveId}/access`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, principalType: 'agent', principalId: 'feedback-analyst', level: 'read' }),
    });
  const unshare = (who: string, grantId: string) => as(who, `/v1/drives/${driveId}/access/${grantId}`, { method: 'DELETE' });

  test("a person's own session neither gives an agent their own folder nor takes it back; the person does both; off, the session does both, as before", async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const own = await ensurePersonalFolder(drive, OWNER);
    const held = async () => (await listFolderGrants(drive)).filter((g) => g.path === own && g.principalType === 'agent').map((g) => g.level);
    try {
      await flagged(true);
      const refused = await share(PRIVATE, own);
      expect([refused.status, (await body(refused)).code]).toEqual([403, 'session_cannot_share']);
      expect(await held()).toEqual([]);

      const byPerson = await share('person', own);
      expect(byPerson.status).toBe(200);
      const { grantId } = (await byPerson.json()) as { grantId: string };
      const kept = await unshare(PRIVATE, grantId);
      expect([kept.status, (await body(kept)).code]).toEqual([403, 'session_cannot_share']);
      expect(await held()).toEqual(['read']);
      // 202 while a synthetic box cannot detach: the grant is gone either way.
      expect((await unshare('person', grantId)).ok).toBe(true);
      expect(await held()).toEqual([]);

      await flagged(false);
      const before = await share(PRIVATE, own);
      expect(before.status).toBe(200);
      expect((await unshare(PRIVATE, ((await before.json()) as { grantId: string }).grantId)).ok).toBe(true);
      expect(await held()).toEqual([]);
    } finally {
      await restore();
    }
  });

  test('a session that may write a folder neither deletes nor moves a folder in it shared with a person; what nobody shared, it does', async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const inner = `${REPORTS}/Q3`;
    const grantId = await setFolderGrant({ drive, path: inner, principal: { type: 'user', id: OWNER }, level: 'read', grantedBy: OWNER, source: 'manual' });
    const rm = (path: string) => as(SCHEDULED, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}&recursive=true`, { method: 'DELETE' });
    const mv = (from: string, to: string) =>
      as(SCHEDULED, `/v1/drives/${driveId}/files/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to }) });
    const stored = async () => (await listFolderGrants(drive, { people: true })).filter((g) => g.grantId === grantId).map((g) => g.path);
    try {
      await flagged(true);
      writes.length = 0;
      expect((await rm(inner)).status).toBe(403);
      expect((await mv(inner, `${REPORTS}/Old`)).status).toBe(403);
      expect(writes).toEqual([]);
      expect(await stored()).toEqual([inner]);
      expect((await rm(`${REPORTS}/Q1`)).status).toBe(204);
      expect((await mv(`${REPORTS}/Q2`, `${REPORTS}/Q2 final`)).status).toBe(200);
      expect(writes).toEqual([`rm ${REPORTS}/Q1`, `mv ${REPORTS}/Q2 ${REPORTS}/Q2 final`]);
    } finally {
      await restore();
      await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, grantId));
    }
  });

  test("a person's own session holds manage on their folder, and still neither deletes nor moves one in it that is shared; the person does; off, the session does, as before", async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const own = await ensurePersonalFolder(drive, OWNER);
    const shared = `${own}/Shared`;
    const give = () => setFolderGrant({ drive, path: shared, principal: { type: 'user', id: SYNTHETIC_PEER }, level: 'read', grantedBy: OWNER, source: 'manual' });
    const rm = (who: string, path: string) => as(who, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}&recursive=true`, { method: 'DELETE' });
    const mv = (who: string, from: string, to: string) =>
      as(who, `/v1/drives/${driveId}/files/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to }) });
    const paths = async () => (await listFolderGrants(drive, { people: true })).filter((g) => g.principalId === SYNTHETIC_PEER).map((g) => g.path);
    try {
      await flagged(true);
      await give();
      writes.length = 0;
      const answers = [await rm(PRIVATE, shared), await mv(PRIVATE, shared, `${own}/Renamed`)];
      for (const r of answers) expect([r.status, (await body(r)).code]).toEqual([403, 'session_cannot_share']);
      expect(writes).toEqual([]);
      expect(await paths()).toEqual([shared]);
      // A folder nobody shared is the session's to delete.
      expect((await rm(PRIVATE, `${own}/Drafts`)).ok).toBe(true);
      expect((await rm('person', shared)).ok).toBe(true);
      expect(await paths()).toEqual([]);

      // Off, no share with a person counts: the session deletes the folder, as before.
      await flagged(false);
      await give();
      expect((await rm(PRIVATE, shared)).ok).toBe(true);
    } finally {
      await restore();
      await db.delete(roleAssignments).where(eq(roleAssignments.principalId, SYNTHETIC_PEER));
    }
  });
});
