/**
 * Integration test (real Postgres, Platinum faked at `fetch`): a box that
 * mounts the Files folder `/Memory` (drives/service.ts). With the flag
 * `config_one_tree` off it is a folder like any other: the create, an access
 * change and a turn run the statements they run for a box that mounts
 * `/Team`. With the flag on it is the workspace's memory, and the box
 * follows an access change.
 */
import { describe, expect, test } from 'bun:test';
import { sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { DRIVE_MOUNTS_METADATA_KEY, findProjectDrive, followAccessChange, followPendingMountPass, type RecordedDriveMount, recordBootedBox } from '../drives/service';
import { runWithContext } from '../lib/request-context';
import { stageSnapshot } from '../lib/server-timing';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRows } from '../workspaces/rows';
import { platinum } from './helpers/config-import';
import { installFollowSuite, person, startSession, type World, world } from './helpers/project-folder-follow';

installFollowSuite('integration-memory-mount-follow');

const statements = (run: () => Promise<unknown>): Promise<number> =>
  runWithContext('GET', '/test', async () => {
    await run();
    return stageSnapshot().db?.count ?? 0;
  });

/** A session of someone with no right on the workspace's files, whose running box mounts `subdir` read-write. */
async function boxWith(w: World, subdir: string) {
  const { sessionId } = await startSession(w, await person(w, 'nobody'));
  const drive = (await findProjectDrive(w.projectId))!;
  const mount: RecordedDriveMount = { driveId: drive.driveId, kind: 'project', mountPath: `/drives${subdir.toLowerCase()}`, subdir, readOnly: false, role: 'drive' };
  const externalId = `sbx-memory-${sessionId.slice(0, 8)}`;
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, provider: 'platinum', externalId, status: 'active', metadata: { [DRIVE_MOUNTS_METADATA_KEY]: [mount] } });
  platinum.sandboxes.set(externalId, new Map([[mount.mountPath, { volume: drive.platinumVolumeName, read_only: false, subdir }]]));
  return { sessionId, externalId, mount };
}

const costs = async (box: Awaited<ReturnType<typeof boxWith>>, oneTree = false) => ({
  create: await statements(() => recordBootedBox(box.sessionId, { provider: 'platinum', externalId: box.externalId, oneTree }, [box.mount], async () => ({}))),
  accessChange: await statements(() => followAccessChange({ sessionId: box.sessionId })),
  turn: await statements(() => followPendingMountPass(box.sessionId)),
});

describe('a box that mounts /Memory', () => {
  test('flag off: it costs what a box with any other folder costs, and keeps its mount', async () => {
    const w = await world('memory-off');
    const [team, memory] = [await boxWith(w, '/Team'), await boxWith(w, '/Memory')];
    platinum.reset();
    expect(await costs(memory)).toEqual(await costs(team));
    expect(platinum.sandboxes.get(memory.externalId)?.has('/drives/memory')).toBe(true);
  });

  test('flag on: an access change takes the folder from a box above its level', async () => {
    const w = await world('memory-on');
    await updateProjectRows(eq(projectsView.projectId, w.projectId), { metadata: metadataMergeSubtree('experimental', { path_access: true, config_one_tree: true }) });
    const box = await boxWith(w, '/Memory');
    await recordBootedBox(box.sessionId, { provider: 'platinum', externalId: box.externalId, oneTree: true }, [box.mount], async () => ({}));
    expect(platinum.sandboxes.get(box.externalId)?.has('/drives/memory')).toBe(false);
  });

  test('flag on since the create planned the box: its turn is refused while it holds the folder above its level', async () => {
    const w = await world('memory-raced');
    const box = await boxWith(w, '/Memory');
    await updateProjectRows(eq(projectsView.projectId, w.projectId), { metadata: metadataMergeSubtree('experimental', { path_access: true, config_one_tree: true }) });
    await recordBootedBox(box.sessionId, { provider: 'platinum', externalId: box.externalId }, [box.mount], async () => ({}));
    await expect(followPendingMountPass(box.sessionId)).rejects.toThrow('still holds a folder above the level');
  });
});
