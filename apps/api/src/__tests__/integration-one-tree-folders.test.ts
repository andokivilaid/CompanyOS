/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the Files of a workspace with the flag `config_one_tree` on (One Tree Plan
 * P3 and P7). `/Project` is gone: not listed, not mounted, 404 for every
 * path in it, whoever asks and whatever grant is stored there. Workspace
 * memory is the Files folder `/Memory`, and each person and session holds
 * there exactly the level they held on `/Project/Memory` before.
 * The world is the project folder's (helpers/project-folder-access.ts).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { sessionSandboxes } from '@kortix/db';
import { db } from '../shared/db';
import { findProjectDrive, followPendingMountPass, sessionDriveNotes, setFolderGrant } from '../drives/service';
import {
  ACCOUNT, accessOf, ADMIN, BLIND, codeOf, driveId, GOVERNED_READS, HALF, HELPER, installProjectFolderAccessSuite, LEFT, list, listed, MEMBER, MERGES, move, OWNER, plan, PROJECT, read, READER,
  remove, REVOKED, setProject, share, upload, volumeName, WRITER,
} from './helpers/project-folder-access';
import { putFakeFile } from './helpers/config-import';

installProjectFolderAccessSuite('integration-one-tree-folders.test.ts');

const PEOPLE = { OWNER, READER, WRITER, HALF, MEMBER, ADMIN };
const SESSIONS: Record<string, [string, string]> = { MERGES: [MERGES, WRITER], GOVERNED_READS: [GOVERNED_READS, WRITER], BLIND: [BLIND, WRITER], LEFT: [LEFT, OWNER], REVOKED: [REVOKED, WRITER] };

/** What each person may do in folder `dir`: the level its listing answers, or the status. */
async function peopleAt(dir: string): Promise<Record<string, string | number>> {
  const out: Record<string, string | number> = {};
  for (const [name, id] of Object.entries(PEOPLE)) {
    const res = await list(id, dir);
    out[name] = res.status === 200 ? (await listed(res)).access : res.status;
  }
  return out;
}

/** How each session mounts `path`, through its deepest mount: `write`, `read` or null. */
async function sessionsAt(path: string): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const [name, [id, person]] of Object.entries(SESSIONS)) {
    const mounts = (await plan(id, person)).mounts.filter((m) => path === m.path || path.startsWith(`${m.path}/`));
    out[name] = mounts.length ? (mounts.some((m) => !m.readOnly) ? 'write' : 'read') : null;
  }
  return out;
}

const mounted = async (id: string, person: string) => (await plan(id, person)).mounts.map((m) => [m.path, m.mountPath, m.readOnly ? 'read' : 'write']);

let before: { people: Record<string, string | number>; sessions: Record<string, string | null> };

beforeAll(async () => {
  // Stored shares in the project folder, made with `path_access` on: a guide shared with the agent, and with a member.
  const drive = (await findProjectDrive(PROJECT))!;
  await setFolderGrant({ drive, path: '/Project/docs', principal: { type: 'agent', id: HELPER }, level: 'write', grantedBy: OWNER });
  await setFolderGrant({ drive, path: '/Project/docs', principal: { type: 'user', id: MEMBER }, level: 'read', grantedBy: OWNER });
  // A session credential authenticates only while its box is provisioning or active.
  for (const id of [GOVERNED_READS, BLIND]) await db.insert(sessionSandboxes).values({ sandboxId: id, sessionId: id, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'provisioning' });
  await setProject({ configVolume: true, made: true, pathAccess: true });
  before = { people: await peopleAt('/Project/Memory'), sessions: await sessionsAt('/Project/Memory') };
  putFakeFile(volumeName, '/Memory/notes.md', Buffer.from('# Notes\n'));
  await setProject({ configVolume: true, made: true, oneTree: true });
});

describe('/Project is gone', () => {
  test('it is not listed at the top, for an owner or a member it was shared with', async () => {
    for (const who of [OWNER, ADMIN, WRITER, MEMBER]) {
      const top = await listed(await list(who, '/'));
      expect(top.entries.map((e) => e.path)).not.toContain('/Project');
    }
    expect((await listed(await list(OWNER, '/'))).entries.map((e) => e.path)).toContain('/Memory');
  });

  test('every path in it answers 404 to every verb, and nothing is written there', async () => {
    for (const who of [OWNER, MEMBER, WRITER, GOVERNED_READS]) {
      const answers = {
        list: (await list(who, '/Project')).status,
        folder: (await list(who, '/Project/docs')).status,
        read: (await read(who, '/Project/docs/guide.md')).status,
        write: (await upload(who, '/Project/docs/new.md', 'x')).status,
        remove: (await remove(who, '/Project/docs', true)).status,
        move: (await move(who, '/Project/docs', '/Shared/docs')).status,
        access: (await accessOf(who, '/Project/docs')).status,
      };
      expect([who, answers]).toEqual([who, { list: 404, folder: 404, read: 404, write: 404, remove: 404, move: 404, access: 404 }]);
    }
    expect((await share(OWNER, '/Project/docs')).status).toBe(404);
    expect((await move(OWNER, '/Shared', '/Project/x')).status).toBe(404);
  });

  test('no session mounts it, whatever grant its agent holds there', async () => {
    for (const [id, person] of Object.values(SESSIONS)) {
      expect((await plan(id, person)).mounts.filter((m) => m.path.startsWith('/Project'))).toEqual([]);
    }
  });

  test('a box that still mounts it is above its level: the turn is refused until a pass takes it away', async () => {
    const session = { driveId, kind: 'project', readOnly: false, role: 'drive' };
    await db.insert(sessionSandboxes).values({
      sandboxId: MERGES, sessionId: MERGES, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'active',
      metadata: { driveMounts: [{ ...session, mountPath: '/drives/project', subdir: '/Project' }] },
    });
    await expect(followPendingMountPass(MERGES)).rejects.toThrow('still holds a folder above the level');
    await db.update(sessionSandboxes).set({ metadata: { driveMounts: [{ ...session, mountPath: '/drives/memory', subdir: '/Memory' }] } }).where(eq(sessionSandboxes.sessionId, MERGES));
    await followPendingMountPass(MERGES);
  });
});

describe('/Memory takes the place of /Project/Memory', () => {
  test('each person holds the level they held before the switch', async () => {
    expect(before.people).toEqual({ OWNER: 'manage', READER: 'read', WRITER: 'write', HALF: 'read', MEMBER: 404, ADMIN: 'manage' });
    expect(await peopleAt('/Memory')).toEqual(before.people);
  });

  test('each session mounts it at the level it had, at /drives/memory', async () => {
    expect(before.sessions).toEqual({ MERGES: 'write', GOVERNED_READS: 'read', BLIND: null, LEFT: 'write', REVOKED: 'write' });
    expect(await sessionsAt('/Memory')).toEqual(before.sessions);
    expect(await mounted(GOVERNED_READS, WRITER)).toContainEqual(['/Memory', '/drives/memory', 'read']);
    expect(await mounted(MERGES, WRITER)).toContainEqual(['/Memory', '/drives/memory', 'write']);
  });

  test('it is never deleted, moved or renamed, and its files are', async () => {
    expect((await remove(OWNER, '/Memory', true)).status).toBe(400);
    expect((await move(OWNER, '/Memory', '/Notes')).status).toBe(400);
    expect((await upload(WRITER, '/Memory/new.md', '# New\n')).status).toBe(200);
    expect((await remove(WRITER, '/Memory/new.md')).status).toBe(204);
  });

  test('a session reads it through the Drive API at its mount level', async () => {
    expect((await read(GOVERNED_READS, '/Memory/notes.md')).status).toBe(200);
    expect((await upload(GOVERNED_READS, '/Memory/notes.md', 'x')).status).toBe(403);
    expect((await read(BLIND, '/Memory/notes.md')).status).toBe(404);
  });

  test('a name a person could take for it is reserved: a new top folder, a rename and a share answer 409', async () => {
    for (const name of ['/memory', '/Memory.', '/Мemory']) {
      expect([name, (await upload(OWNER, `${name}/x.md`, 'x')).status]).toEqual([name, 409]);
    }
    expect(await codeOf(await move(OWNER, '/Shared', '/memory'))).toBe('files_reserved_name_taken');
    expect((await upload(OWNER, '/Memory/x.md', 'x')).status).toBe(200);
  });
});

describe('/drives/README.md', () => {
  test('a session that mounts /Memory is told it is the workspace memory; one that does not, where it is', async () => {
    const withIt = (await sessionDriveNotes(MERGES)).text;
    expect(withIt).toContain('| /drives/memory | /Memory (the workspace’s memory: everyone who may read the workspace’s files sees it) | read-write |');
    expect(withIt).toContain('/drives/memory is the workspace’s memory (/Memory).');
    expect(withIt).not.toContain('/Project');
    const without = (await sessionDriveNotes(BLIND)).text;
    expect(without).toContain('This workspace’s memory is in its Files folder /Memory, which this session does not mount.');
    expect(without).not.toContain('/Project');
  });
});

test('off again (the flag alone): /Project answers as before, and /Memory is an ordinary folder', async () => {
  await setProject({ configVolume: true, made: true, pathAccess: true });
  expect(await peopleAt('/Project/Memory')).toEqual(before.people);
  expect((await list(READER, '/Memory')).status).toBe(404);
  await setProject({ configVolume: true, made: true, oneTree: true });
});
