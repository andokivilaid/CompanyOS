/**
 * A list of what waits on a person asks, per open folder request, whether that
 * person may decide it (`grantDeciderOf`): `GET /v1/drives/:id/access`, run in
 * this process with the person's own credential. These tests hold who sees
 * which request, and that the reads those asks share run once a request.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { accessGrantRequests, accountMembers, projectMembers } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { driveSubjectFor, ensureProjectDrive, listFolderGrants, removeFolderGrant, setFolderGrant } from '../drives/service';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const PATHS = ['/Finance', '/Design', '/Sales'];
const saved = { platinum: config.PLATINUM_API_KEY, volumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
let mine: SeededProject;
let driveId: string;
const tokens: Record<string, string> = {};

const get = (path: string, who: string) => app.request(path, { headers: { authorization: `Bearer ${tokens[who]}` } });
const statementsOf = (res: Response) => Number(/\bdb;[^,]*desc="n=(\d+)/.exec(res.headers.get('server-timing') ?? '')?.[1] ?? 0);

async function person(name: string, accountRole: 'owner' | 'member'): Promise<string> {
  const userId = crypto.randomUUID();
  await insertIntoView(db, accountMembers, { accountId: mine.account_id, userId, accountRole });
  if (accountRole === 'member') await insertIntoView(db, projectMembers, { accountId: mine.account_id, projectId: mine.project_id, userId, projectRole: 'member' });
  tokens[name] = (await createAccountToken({ accountId: mine.account_id, userId, name })).secretKey;
  return userId;
}

/** Leaves exactly these folder requests open; returns request id → path. */
async function open(paths: string[]): Promise<Map<string, string>> {
  await db.delete(accessGrantRequests).where(eq(accessGrantRequests.projectId, mine.project_id));
  const rows = await db
    .insert(accessGrantRequests)
    .values(paths.map((path, i) => ({
      accountId: mine.account_id, projectId: mine.project_id, requesterType: 'agent', agentName: `agent-${i}`, resourceType: 'folder',
      resourceId: `${driveId}:${path}`, level: 'read', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    })))
    .returning({ id: accessGrantRequests.id, resourceId: accessGrantRequests.resourceId });
  return new Map(rows.map((row) => [row.id, row.resourceId.slice(driveId.length + 1)]));
}

async function listed(who: string, open: Map<string, string>): Promise<{ paths: string[]; statements: number }> {
  const res = await get(`/v1/workspaces/${mine.project_id}/needs-you`, who);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { items: { id: string; kind: string }[]; failed_sources: string[] };
  expect(body.failed_sources).toEqual([]);
  const paths = body.items.filter((item) => item.kind === 'grant').map((item) => [...open].find(([id]) => item.id.includes(id))?.[1] ?? item.id);
  return { paths: paths.sort(), statements: statementsOf(res) };
}

beforeAll(async () => {
  localTestDatabaseUrl();
  // A share with a person counts only with `path_access` on, which needs a storage key. No read here reaches it.
  Object.assign(config, { PLATINUM_API_KEY: 'folder-requests', KORTIX_CONFIG_VOLUMES: '', KORTIX_PATH_ACCESS: '' });
  mine = await seedProject('folder-requests', { metadata: { experimental: { kortix_v2_ux: true, volumes: true, shared_drives: true, config_volume: true, path_access: true } } });
  const owner = await person('owner', 'owner');
  const reader = await person('reader', 'member');
  await person('outsider', 'member');
  const drive = await ensureProjectDrive(mine.account_id, mine.project_id);
  driveId = drive.driveId;
  await setFolderGrant({ drive, path: '/Design', principal: { type: 'user', id: reader }, level: 'read', grantedBy: owner });
}, 60_000);

afterAll(async () => {
  await db.delete(accessGrantRequests).where(eq(accessGrantRequests.projectId, mine.project_id));
  await removeSeeded([mine]);
  Object.assign(config, { PLATINUM_API_KEY: saved.platinum, KORTIX_CONFIG_VOLUMES: saved.volumes, KORTIX_PATH_ACCESS: saved.pathAccess });
});

test('each person sees the folder requests the folder itself lets them decide', async () => {
  const requests = await open(PATHS);
  for (const who of ['owner', 'reader', 'outsider']) {
    const decidable: string[] = [];
    for (const path of PATHS) {
      const res = await get(`/v1/drives/${driveId}/access?path=${encodeURIComponent(path)}`, who);
      if (res.status === 200 && ((await res.json()) as { grantable: boolean }).grantable) decidable.push(path);
    }
    // Two at once: neither takes the other's answer.
    const [first, again] = await Promise.all([listed(who, requests), listed(who, requests)]);
    expect([who, first.paths]).toEqual([who, decidable.sort()]);
    expect(again.paths).toEqual(first.paths);
  }
  // The three answers differ, so the comparison above is not one empty list with another.
  expect((await listed('owner', requests)).paths).toEqual([...PATHS].sort());
  expect((await get(`/v1/drives/${driveId}/access?path=/Design`, 'reader')).status).toBe(200);
  expect((await get(`/v1/drives/${driveId}/access?path=/Sales`, 'reader')).status).toBe(404);
  expect((await listed('outsider', requests)).paths).toEqual([]);
});

test('100 distinct folders share the same reads as one folder', async () => {
  const one = await open(['/Finance']);
  await listed('owner', one);
  const single = (await listed('owner', one)).statements;
  expect(single).toBeGreaterThan(0);
  const paths = Array.from({ length: 100 }, (_, i) => `/Folder${i}`);
  const many = await open(paths);
  const result = await listed('owner', many);
  expect(result.paths).toEqual(paths.sort());
  expect(result.statements).toBe(single);
});

test('concurrent callers see their own grants and a later request sees revocation', async () => {
  const drive = await ensureProjectDrive(mine.account_id, mine.project_id);
  const user = await person('temporary', 'member');
  const requests = await open(['/Temporary', '/Sales']);
  const id = await setFolderGrant({ drive, path: '/Temporary', principal: { type: 'user', id: user }, level: 'read', grantedBy: null });
  const [reader, outsider, owner] = await Promise.all(['temporary', 'outsider', 'owner'].map((who) => listed(who, requests)));
  expect(reader.paths).toEqual(['/Temporary']);
  expect(outsider.paths).toEqual([]);
  expect(owner.paths).toEqual(['/Sales', '/Temporary']);
  await removeFolderGrant(drive, id);
  expect((await listed('temporary', requests)).paths).toEqual([]);
});

test('several requests for one folder ask it once', async () => {
  const one = await open(['/Finance']);
  const single = (await listed('owner', one)).statements;
  const same = await open(['/Finance', '/Finance', '/Finance']);
  const several = await listed('owner', same);
  expect(several.paths).toEqual(['/Finance', '/Finance', '/Finance']);
  expect(several.statements).toBe(single);
});

test('the lookup of a person on a Drive reads their folders while it still asks which agents they may use', async () => {
  const drive = await ensureProjectDrive(mine.account_id, mine.project_id);
  const newcomer = await person('newcomer', 'member');
  // The agents answer only once the newcomer's own folder is there, which the folder read makes.
  let madeMeanwhile = false;
  const agents = async () => {
    for (let i = 0; i < 100 && !madeMeanwhile; i++) {
      madeMeanwhile = (await listFolderGrants(drive)).some((g) => g.principalId === newcomer);
      if (!madeMeanwhile) await Bun.sleep(20);
    }
    return [];
  };
  const caller = await driveSubjectFor(drive, newcomer, async () => false, null, true, agents);
  expect(madeMeanwhile).toBe(true);
  expect(caller.grants.map((g) => [g.path, g.level])).toContainEqual([caller.personalFolder, 'manage']);
  expect(caller.subject.admin).toBe(false);
});
