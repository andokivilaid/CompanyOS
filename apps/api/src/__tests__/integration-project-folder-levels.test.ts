/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): with `path_access` on, `/Project` follows per-folder access like
 * every Files folder (decision AD98, drives/project-folder.ts
 * `sessionProjectFolderLevels`). The world is
 * `helpers/project-folder-access.ts`: sessions of the agent `helper`.
 *
 * - An agent session (a service account credential) mounts `/Project` at
 *   read when its role allows `project.file.read`, else not at all. It writes
 *   `/Project/Memory` (its own read-write mount) when it may write and push
 *   files, the rule a person writes `/Project` by. Repository access off
 *   (view mode, M1) no longer hides the folder.
 * - A session acting as its person (a bound personal key) keeps its
 *   person's level: read, or read-write with file write and push.
 * - A folder a person shares with the agent at write mounts read-write on
 *   its own path, nested in the read-only `/Project`: the Drive API takes a
 *   write there (200) and refuses one outside it (403 `level_insufficient`).
 *   Its README note names the folder. Stopping the share takes the mount and
 *   the write away.
 * - Owners and admins manage `/Project` and share it; a member reads at the
 *   level of their project rights.
 * - With `path_access` off, the levels are as before (AD98 changes nothing).
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  ACCOUNT,
  ADMIN,
  accessOf,
  as,
  BLIND,
  driveId,
  GOVERNED_READS,
  installProjectFolderAccessSuite,
  MEMBER,
  MERGES,
  NO_REPO,
  OWNER,
  plan,
  PROJECT,
  PUSHES,
  READER,
  READS,
  setProject,
  upload,
  volumeName,
  WRITER,
} from './helpers/project-folder-access';

const { eq } = await import('drizzle-orm');
const { driveMountRevocations, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { DRIVE_MOUNTS_METADATA_KEY, followAccessChange, followPendingMountPass, getDrive, removeFolderGrant, renderDriveNotes } = await import('../drives/service');
const { putFakeFile } = await import('./helpers/config-import');

installProjectFolderAccessSuite('project-folder-levels');

beforeAll(async () => {
  // A session credential authenticates only while its box is provisioning or active.
  for (const sessionId of [MERGES, GOVERNED_READS, BLIND, PUSHES, READS, NO_REPO]) {
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'provisioning' });
  }
  putFakeFile(volumeName, '/Project/Apps/a/index.html', Buffer.from('<p>a</p>\n'));
  putFakeFile(volumeName, '/Project/Apps/b/index.html', Buffer.from('<p>b</p>\n'));
});

const shares: string[] = [];

afterEach(async () => {
  const drive = (await getDrive(driveId))!;
  for (const grantId of shares.splice(0)) await removeFolderGrant(drive, grantId);
  await setProject({ configVolume: true, made: true });
});

/** The session's mounts in `/Project`: path and level. */
const projectMounts = async (sessionId: string) =>
  (await plan(sessionId, WRITER)).mounts
    .filter((m) => m.path === '/Project' || m.path.startsWith('/Project/'))
    .map((m) => [m.path, m.readOnly ? 'read' : 'write'])
    .sort();

/** The owner shares `path` with the agent `helper` at `level` through the route. */
async function shareWithHelper(path: string, level: 'read' | 'write') {
  const res = await as(OWNER, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path, principalType: 'agent', principalId: 'helper', level }) });
  const body = (await res.json()) as { grantId?: string; code?: string };
  if (body.grantId) shares.push(body.grantId);
  return { status: res.status, ...body };
}

describe('path_access on: the session levels (AD98)', () => {
  test('agent sessions read /Project at most and write /Project/Memory by the person rule; sessions as their person keep the person level', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    const table: Record<string, string[][]> = {};
    for (const [name, id] of Object.entries({ MERGES, GOVERNED_READS, BLIND, PUSHES, READS, NO_REPO })) table[name] = await projectMounts(id);
    expect(table).toEqual({
      // Agent: file read, write and push → /Project read, /Project/Memory write.
      MERGES: [['/Project', 'read'], ['/Project/Memory', 'write']],
      // Agent: file read only.
      GOVERNED_READS: [['/Project', 'read']],
      // Agent without file read: nothing.
      BLIND: [],
      // Its person (file read, write, push): write.
      PUSHES: [['/Project', 'write']],
      // Its person (file read): read.
      READS: [['/Project', 'read']],
      // Repository access off (view mode) no longer hides /Project.
      NO_REPO: [['/Project', 'read'], ['/Project/Memory', 'write']],
    });
  });

  test('the Drive API follows the same levels: an agent writes memory and nothing else in /Project; its person session writes all of it', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    const answers = [];
    for (const [who, path] of [
      [MERGES, '/Project/Memory/turn.md'],
      [MERGES, '/Project/notes.md'],
      [GOVERNED_READS, '/Project/Memory/turn.md'],
      [PUSHES, '/Project/notes.md'],
      [READS, '/Project/notes.md'],
    ] as const) {
      const res = await upload(who, path, 'Synthetic.\n');
      answers.push([path, res.status, res.status === 200 ? null : ((await res.json()) as { code?: string }).code]);
    }
    expect(answers).toEqual([
      ['/Project/Memory/turn.md', 200, null],
      ['/Project/notes.md', 403, 'level_insufficient'],
      ['/Project/Memory/turn.md', 403, 'level_insufficient'],
      ['/Project/notes.md', 200, null],
      ['/Project/notes.md', 403, 'level_insufficient'],
    ]);
  });

  test('a folder shared with the agent at write mounts read-write on its own and takes writes; a sibling and /Project stay read-only; stopping the share takes it away', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    const shared = await shareWithHelper('/Project/Apps/a', 'write');
    expect(shared.status).toBe(200);
    expect(await projectMounts(GOVERNED_READS)).toEqual([
      ['/Project', 'read'],
      ['/Project/Apps/a', 'write'],
    ]);
    const writes = [];
    for (const path of ['/Project/Apps/a/index.html', '/Project/Apps/b/index.html', '/Project/x.md']) writes.push([path, (await upload(GOVERNED_READS, path, '<p>edit</p>\n')).status]);
    expect(writes).toEqual([
      ['/Project/Apps/a/index.html', 200],
      ['/Project/Apps/b/index.html', 403],
      ['/Project/x.md', 403],
    ]);
    // An agent without file read gets the shared folder alone.
    expect(await projectMounts(BLIND)).toEqual([['/Project/Apps/a', 'write']]);
    // The session's README names the folder it writes.
    const mounts = (await plan(GOVERNED_READS, WRITER)).mounts;
    const notes = renderDriveNotes(
      mounts.map((m) => ({ driveId, name: m.path.split("/").pop()!, kind: 'project', mountPath: m.mountPath, readOnly: m.readOnly, subdir: m.path, openConflicts: 0, latestConflictAt: null })),
      [],
    );
    expect(notes).toContain('It is read-only here. Write only in these folders of it, each at its own path: /Project/Apps/a at');

    const drive = (await getDrive(driveId))!;
    await removeFolderGrant(drive, shares.pop()!);
    expect(await projectMounts(GOVERNED_READS)).toEqual([['/Project', 'read']]);
    expect((await upload(GOVERNED_READS, '/Project/Apps/a/index.html', '<p>again</p>\n')).status).toBe(403);
  });

  test('people: owners and admins manage /Project and share it; a member reads at their project rights; a session never shares', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    const levels: Record<string, unknown> = {};
    for (const [name, id] of Object.entries({ OWNER, ADMIN, WRITER, READER, MEMBER })) {
      const res = await accessOf(id, '/Project/Apps/a');
      const body = (await res.json()) as { access?: string; grantable?: boolean };
      levels[name] = [res.status, body.access ?? null, body.grantable ?? null];
    }
    expect(levels).toEqual({
      OWNER: [200, 'manage', true],
      ADMIN: [200, 'manage', true],
      WRITER: [200, 'write', true],
      READER: [200, 'read', true],
      MEMBER: [404, null, null],
    });
    const byAdmin = await as(ADMIN, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path: '/Project/Apps/b', principalType: 'user', principalId: MEMBER, level: 'read' }) });
    const grant = (await byAdmin.json()) as { grantId?: string };
    if (grant.grantId) shares.push(grant.grantId);
    expect(byAdmin.status).toBe(200);
    const byWriter = await as(WRITER, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path: '/Project/Apps/b', principalType: 'agent', principalId: 'helper', level: 'write' }) });
    expect([byWriter.status, ((await byWriter.json()) as { code?: string }).code]).toEqual([403, 'share_needs_manage']);
    const bySession = await as(MERGES, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path: '/Project/Apps/b', principalType: 'agent', principalId: 'helper', level: 'write' }) });
    expect(bySession.status).toBe(403);
  });
});

describe('path_access on: a box that mounts only a folder shared inside /Project (AD98)', () => {
  /** The box of `sessionId` records `mounts` alone, as its last pass left it; no pass is pending. */
  async function recordBox(sessionId: string, mounts: object[]) {
    await db.update(sessionSandboxes).set({ metadata: { [DRIVE_MOUNTS_METADATA_KEY]: mounts } }).where(eq(sessionSandboxes.sessionId, sessionId));
    await db.delete(driveMountRevocations).where(eq(driveMountRevocations.sandboxId, sessionId));
  }
  const recorded = async (sessionId: string) => {
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    return (((row?.metadata ?? {}) as Record<string, unknown>)[DRIVE_MOUNTS_METADATA_KEY] ?? []) as Array<{ subdir: string; readOnly: boolean }>;
  };
  const turn = (sessionId: string) => followPendingMountPass(sessionId).then(() => 'ran', (err: Error) => err.name);
  // As after a stopped share whose detach failed: the box still writes `/Project/Apps/a`, and `/Project` is not mounted.
  const SHARED_A = { driveId, kind: 'project', mountPath: '/drives/a', readOnly: false, subdir: '/Project/Apps/a', role: 'drive' };

  test('its turn is refused while it writes a folder no share gives it now; with the share it runs', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    try {
      await recordBox(BLIND, [SHARED_A]);
      expect(await turn(BLIND)).toBe('ProjectFolderStayed');
      expect(await shareWithHelper('/Project/Apps/a', 'write')).toMatchObject({ status: 200 });
      await recordBox(BLIND, [SHARED_A]);
      expect(await turn(BLIND)).toBe('ran');
    } finally {
      await recordBox(BLIND, []);
    }
  });

  test('an access change brings it in line: the folder no share gives it now leaves its record', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    try {
      await recordBox(BLIND, [SHARED_A]);
      await followAccessChange({ sessionId: BLIND });
      expect((await recorded(BLIND)).map((m) => m.subdir)).not.toContain('/Project/Apps/a');
    } finally {
      await recordBox(BLIND, []);
    }
  });
});

describe('path_access off: the levels are as before', () => {
  test('an agent that may merge mounts /Project read-write; view-mode repository access off mounts nothing', async () => {
    await setProject({ configVolume: true, made: true });
    expect(await projectMounts(MERGES)).toEqual([['/Project', 'write']]);
    expect(await projectMounts(GOVERNED_READS)).toEqual([['/Project', 'read']]);
    expect(await projectMounts(NO_REPO)).toEqual([]);
  });
});
