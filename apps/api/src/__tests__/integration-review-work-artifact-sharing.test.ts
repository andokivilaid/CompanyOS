/** Real routes and database, faked storage: a review follows the sharing of the artifacts in it and never widens it by itself. */
import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { artifacts, drives, projectSessions, reviewItems, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import * as realVolumes from '../drives/volumes';
import { db } from '../shared/db';

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  statVolumeFile: async () => ({ size: 1, contentType: 'text/html', version: 'v1' }),
  listVolumeFiles: async () => [],
  listVolumeCommits: async () => [],
}));
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { createAutomergeWorld } = await import('./helpers/automerge-world');
const { ensureProjectDrive } = await import('../drives/service');
const { reviewerSight } = await import('../artifacts/review');
const { getArtifact, personViewer } = await import('../artifacts/service');

let world: Awaited<ReturnType<typeof createAutomergeWorld>>;
let owner: string, manager: string, editor: string, path: string, sessionId: string, driveId: string, artifactId: string;

beforeAll(async () => {
  world = await createAutomergeWorld('work-review-sharing');
  await world.setFlag(true, 'review_outcome');
  sessionId = (await world.session('builder', world.OWNER)).sessionId;
  await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, sessionId));
  [owner, manager, editor] = await Promise.all([world.OWNER, world.MANAGER, world.EDITOR].map((user) => world.personToken(user)));
  path = `/v1/projects/${world.project.project_id}/review/items`;
  ({ driveId } = await ensureProjectDrive(world.project.account_id, world.project.project_id));
  await db.update(drives).set({ platinumVolumeId: 'vol' }).where(eq(drives.driveId, driveId));
  // An editor receives a review only when they may run its agent.
  await world.grantAgents([world.OWNER, world.MANAGER, world.EDITOR]);
});
afterAll(async () => {
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
  await db.delete(artifacts).where(eq(artifacts.projectId, world.project.project_id));
  await world.remove();
});
beforeEach(() => {
  artifactId = crypto.randomUUID();
});

const scope = () => ({ projectId: world.project.project_id, accountId: world.project.account_id });
const setSharedWith = (ids: string[]) => db.update(artifacts).set({ sharedWithUserIds: ids }).where(eq(artifacts.artifactId, artifactId));
const sharedWith = async () => (await getArtifact(world.project.project_id, artifactId))!.sharedWithUserIds;

/** A private artifact of `creator`, submitted by them and waiting for `reviewer`. */
async function waiting(creator: string, reviewer: string) {
  await db.insert(artifacts).values({
    ...scope(), driveId, artifactId, folder: true, createdByUserId: creator, visibility: 'private',
    title: 'Secret plan', root: `/pages/secret-${artifactId}`, entry: 'index.html', type: 'html',
  });
  const file = { path: 'secret/index.html', ref: 'v1', artifact_id: artifactId, title: 'Secret plan' };
  const event = { id: crypto.randomUUID(), revision: 1, at: new Date().toISOString(), request: 'r', fingerprint: 'f' };
  const [row] = await db
    .insert(reviewItems)
    .values({
      ...scope(), kind: 'output', title: 'Review the page', summary: '', risk: 'none', agent: 'builder', status: 'needs_you',
      originSessionId: sessionId, createdBy: creator,
      metadata: {
        work: {
          revision: 1, reviewer_id: reviewer, next: 'Publish', files: [file],
          events: [
            { ...event, kind: 'submitted', actor_id: creator, files: [file] },
            { ...event, id: crypto.randomUUID(), kind: 'comment', actor_id: creator, feedback: 'Here', anchor: { path: file.path, location: 'Budget' } },
          ],
        },
      },
    })
    .returning();
  return `${path}/${row!.reviewItemId}`;
}
const act = (url: string, token: string, body: Record<string, unknown>) =>
  world.post(`${url}/act`, token, { key: crypto.randomUUID(), revision: 1, ...body });

test('a review names an artifact only to people who can open it', async () => {
  const url = await waiting(world.OWNER, world.OWNER);
  const read = async (token: string) => JSON.stringify(await world.get(url, token));
  expect(await read(owner)).toContain('Secret plan');
  // Its kind goes with its name: only to people who can open it.
  expect(await read(owner)).toContain('"kind":"page"');
  expect(await read(manager)).not.toContain('"kind":"page"');
  for (const seen of [await read(manager), JSON.stringify(await world.get(path, manager))]) {
    expect(seen).toContain('Private artifact');
    expect(seen).not.toMatch(/Secret plan|secret\/index\.html|Budget/);
  }
  await setSharedWith([world.MANAGER]);
  expect(await read(manager)).toContain('Secret plan');
});

test('taking a review over needs the artifact shared first, and shares nothing', async () => {
  const url = await waiting(world.OWNER, world.OWNER);
  expect((await act(url, manager, { verdict: 'takeover' })).status).toBe(403);
  expect(await sharedWith()).toEqual([]);
  await setSharedWith([world.MANAGER]);
  expect((await act(url, manager, { verdict: 'takeover' })).status).toBe(200);
});

test('a handoff shares only what the person handing over may share', async () => {
  const own = await waiting(world.OWNER, world.OWNER);
  expect((await act(own, owner, { verdict: 'reassign', reviewer_id: world.MANAGER })).status).toBe(200);
  expect(await sharedWith()).toEqual([world.MANAGER]);

  artifactId = crypto.randomUUID();
  const others = await waiting(world.MANAGER, world.OWNER);
  const handOver = () => act(others, owner, { verdict: 'reassign', reviewer_id: world.EDITOR });
  expect((await handOver()).status).toBe(403);
  expect(await sharedWith()).toEqual([]);
  // The same handoff passes once its creator shared it: nothing else refuses it.
  await setSharedWith([world.EDITOR]);
  expect((await handOver()).status).toBe(200);
  expect(await world.get(others, editor)).toMatchObject({ review_item: { metadata: { work: { can_act: true } } } });
});

test('no share without artifact write', async () => {
  await waiting(world.OWNER, world.OWNER);
  const row = (await getArtifact(world.project.project_id, artifactId))!;
  const [sharer, reviewer] = await Promise.all([world.OWNER, world.MANAGER].map(async (user) => (await personViewer(scope(), user, {}))!));
  expect(await reviewerSight(row, reviewer!, sharer!)).toBe('share');
  await expect(reviewerSight(row, reviewer!, { ...sharer!, artifactWrite: false })).rejects.toMatchObject({ code: 'reviewer_cannot_view' });
});
