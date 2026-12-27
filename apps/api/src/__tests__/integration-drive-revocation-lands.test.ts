/**
 * Integration test (real local DB, real drive worker): what a mount pass does
 * with the refusals storage answers for a running box.
 *
 *   - A folder that is not attached yet is not a revocation: a mount that
 *     landed meanwhile counts as done, and a box that settles is asked again.
 *   - A folder the session lost, still used by a program in the box: the
 *     programs that use it end, and the folder leaves in the same pass.
 *   - A folder that still does not leave stays pending and fenced, is tried
 *     again within a minute each time, and after a fixed time the box stops.
 *
 * Storage and the provider are faked at the volumes module; grants, the
 * worker, the box stop and the DB are real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { accountMembers, accounts, driveMountRevocations, projectSessions, projects, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import * as realProviders from '../platform/providers';
import { config } from '../config';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

type Mount = { mountPath: string; volume: string; readOnly: boolean; subdir: string; state: string };
/** The one box's mounts, as Platinum lists them. */
let guest = new Map<string, Mount>();
/** The refusals the next detaches of a path answer, in order; `always` never runs out. */
let detachRefusals: string[] = [];
let detachAlways: string | null = null;
/** What the box's holders do when they are asked to end. */
let endHolders: () => void = () => {};
/** Runs before the attach answers. */
let onAttach: (path: string) => void = () => {};
let volumeName = '';
const calls: string[] = [];
const stops: unknown[] = [];

const refusal = (code: string) => new realVolumes.DriveStorageError(409, `refused ${code}`, code);

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ((volumeName = name), { name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 8,
  sandboxMountPaths: async () => [...guest.keys()],
  sandboxVolumeMounts: async () => [...guest.values()].map((m) => ({ ...m })),
  attachSandboxVolume: async (_box: string, mountPath: string, input: { volume: { name: string }; readOnly: boolean; subdir?: string }) => {
    calls.push(`attach ${mountPath}`);
    onAttach(mountPath);
    guest.set(mountPath, { mountPath, volume: input.volume.name, readOnly: input.readOnly, subdir: input.subdir ?? '/', state: 'mounted' });
  },
  detachSandboxVolume: async (_box: string, mountPath: string) => {
    calls.push(`detach ${mountPath}`);
    const code = detachAlways ?? detachRefusals.shift();
    if (code) throw refusal(code);
    guest.delete(mountPath);
  },
  endGuestHolders: async (_box: string, mountPath: string) => {
    calls.push(`end holders ${mountPath}`);
    endHolders();
  },
  unmountInGuest: async () => {},
  execInSandbox: async () => {},
}));
const { getProvider } = realProviders;
mock.module('../platform/providers', () => ({
  ...realProviders,
  getProvider: (name: never) => ({
    ...getProvider(name),
    stop: async (_id: string, opts: unknown) => {
      stops.push(opts);
      detachAlways = null;
    },
  }),
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

await import('../index');
const service = await import('../drives/service');
const { ensureProjectDrive, setFolderGrant, queueDriveAttach, enforceDriveMounts, authorizedSyncMounts, setMountPassWaitsForTests } = service;
const { retryPendingRevocations } = await import('../worker/jobs/drive');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const AGENT = crypto.randomUUID();
let SESSION = '';
let drive: Awaited<ReturnType<typeof ensureProjectDrive>>;

const lines: Array<[string, string, unknown]> = [];
const spies = (['error', 'warn', 'info'] as const).map((level) =>
  spyOn(logger, level).mockImplementation(((message: string, extra?: unknown) => void lines.push([level, message, extra])) as never),
);
const drivesLines = (level: string) => lines.filter(([l, m]) => l === level && m.startsWith('[drives]'));

const recorded = (subdir: string, readOnly = false) => ({
  driveId: drive.driveId, kind: 'project', mountPath: `/drives/${subdir.slice(1).toLowerCase()}`, readOnly, subdir, role: 'drive', live: true,
});
const row = async () => (await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, SESSION)))[0]!;
const pendingRow = async () => (await db.select().from(driveMountRevocations).where(eq(driveMountRevocations.sandboxId, SESSION)))[0] ?? null;
const recordedFolders = async () => ((await row()).metadata as { driveMounts: Array<{ subdir: string }> }).driveMounts.map((m) => m.subdir);
const pass = () => enforceDriveMounts({ sandboxIds: [SESSION] });
async function workerPass() {
  await db.update(driveMountRevocations).set({ notBefore: new Date(Date.now() - 1_000) }).where(eq(driveMountRevocations.sandboxId, SESSION));
  await retryPendingRevocations();
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'drive-revocation-lands' });
  await db.insert(projects).values({
    projectId: PROJECT, accountId: ACCOUNT, name: 'drive-revocation-lands',
    repoUrl: 'https://example.test/drive-revocation-lands.git',
    metadata: { experimental: { volumes: true, shared_drives: true } },
  });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  await db.insert(serviceAccounts).values({
    serviceAccountId: AGENT, accountId: ACCOUNT, projectId: PROJECT, agentName: 'editor', name: 'editor',
    secretHash: `drive-revocation-lands-${AGENT}`, publicPrefix: 'kortix_sa_drl',
  });
  clearAuthorizeCaches();
  setMountPassWaitsForTests(1);
  drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  await setFolderGrant({ drive, path: '/Audio', principal: { type: 'agent', id: AGENT }, level: 'write', grantedBy: OWNER });
});

beforeEach(async () => {
  SESSION = crypto.randomUUID();
  guest = new Map([['/workspace', { mountPath: '/workspace', volume: 'ws', readOnly: false, subdir: '/', state: 'mounted' }]]);
  detachRefusals = [];
  detachAlways = null;
  endHolders = () => {};
  onAttach = () => {};
  calls.length = stops.length = lines.length = 0;
  await db.insert(projectSessions).values({
    sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT, branchName: SESSION, createdBy: OWNER,
    visibility: 'project', origin: 'trigger', agentName: 'editor',
  });
  await db.insert(sessionSandboxes).values({
    sandboxId: SESSION, sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum',
    externalId: `box-${SESSION.slice(0, 8)}`, status: 'active', config: {}, metadata: { driveMounts: [] },
  });
  // The box has the folder the agent keeps.
  await pass();
  calls.length = lines.length = 0;
});

afterEach(async () => {
  await db.delete(projectSessions).where(eq(projectSessions.sessionId, SESSION));
});

afterAll(async () => {
  for (const s of spies) s.mockRestore();
  setMountPassWaitsForTests(null);
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

/** The box also holds a folder its agent has no access to: access that was removed. */
async function boxHoldsLostFolder() {
  guest.set('/drives/video', { mountPath: '/drives/video', volume: volumeName, readOnly: false, subdir: '/Video', state: 'mounted' });
  await db
    .update(sessionSandboxes)
    .set({ metadata: { driveMounts: [recorded('/Audio'), recorded('/Video')] } })
    .where(eq(sessionSandboxes.sandboxId, SESSION));
}
const fenced = async () => {
  const box = await row();
  return (await authorizedSyncMounts({ ...box, sandboxId: SESSION, sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT })).map((m) => m.subdir);
};

describe('a folder the session may use that is not attached yet', () => {
  const hold = (state: string) => guest.set('/drives/audio', { ...guest.get('/drives/audio')!, state });

  test('a held folder that landed by the second look is done: nothing leaves the box', async () => {
    hold('pending');
    const listing = guest.get('/drives/audio')!;
    // Platinum mounts it between the pass's two looks.
    const real = guest.values.bind(guest);
    let looks = 0;
    guest.values = () => ((looks++ && (listing.state = 'mounted')), real());
    await queueDriveAttach(SESSION, '1 folder(s) refused at boot');
    await workerPass();
    expect(calls).toEqual([]);
    expect(await pendingRow()).toBeNull();
    expect(await recordedFolders()).toEqual(['/Audio']);
    expect(drivesLines('error')).toEqual([]);
  });

  test('a mount that changes while the pass takes it out is asked again in the pass', async () => {
    hold('pending');
    detachRefusals = ['mount_state_changed', 'mount_state_changed'];
    await pass();
    expect(calls).toEqual(['detach /drives/audio', 'detach /drives/audio', 'detach /drives/audio', 'attach /drives/audio']);
    expect(await pendingRow()).toBeNull();
    expect(drivesLines('error')).toEqual([]);
  });

  test('a folder that cannot be attached now is named so, never as a revocation, with the storage code', async () => {
    guest.delete('/drives/audio');
    onAttach = () => {
      throw refusal('mount_state_changed');
    };
    await pass();
    expect((await pendingRow())?.lastError).toContain('attach');
    expect(drivesLines('error')).toEqual([]);
    expect(drivesLines('warn').filter(([, m]) => m.includes('REVOCATION'))).toEqual([]);
    const said = JSON.stringify(drivesLines('info'));
    expect(said).toContain('not attached yet');
    expect(said).toContain('mount_state_changed');
    expect(stops).toEqual([]);
  });
});

describe('a folder the session lost', () => {
  test('a program that still uses it ends, and the folder leaves in the same pass', async () => {
    await boxHoldsLostFolder();
    detachAlways = 'volume_busy';
    endHolders = () => {
      detachAlways = null;
    };
    await pass();
    expect(calls.filter((c) => c.startsWith('end holders'))).toEqual(['end holders /drives/video']);
    expect([...guest.keys()]).toEqual(['/workspace', '/drives/audio']);
    expect(await recordedFolders()).toEqual(['/Audio']);
    expect(await pendingRow()).toBeNull();
    expect(stops).toEqual([]);
  });

  test('while it does not leave it is pending and fenced, retried within a minute, and named as an error with its code', async () => {
    await boxHoldsLostFolder();
    detachAlways = 'volume_busy';
    await pass();
    expect(await recordedFolders()).toContain('/Video');
    expect((await pendingRow())?.lastError).toContain('volume_busy');
    expect(await fenced()).toEqual(['/Audio']);
    // Long after the first try the wait is still bounded.
    await db.update(driveMountRevocations).set({ attempts: 9 }).where(eq(driveMountRevocations.sandboxId, SESSION));
    await workerPass();
    const wait = (await pendingRow())!.notBefore.getTime() - Date.now();
    expect(wait).toBeLessThanOrEqual(60_000);
    expect(await fenced()).toEqual(['/Audio']);
    const errors = JSON.stringify(drivesLines('error'));
    expect(errors).toContain('REVOCATION');
    expect(errors).toContain('volume_busy');
    expect(stops).toEqual([]);
  });

  test('after the bound the box stops without its memory, and the folder is gone from its record', async () => {
    await boxHoldsLostFolder();
    detachAlways = 'volume_busy';
    await pass();
    await db
      .update(sessionSandboxes)
      .set({ metadata: sql`${sessionSandboxes.metadata} || jsonb_build_object('driveRevocationSince', ${Date.now() - 10 * 60_000}::bigint)` })
      .where(eq(sessionSandboxes.sandboxId, SESSION));
    await workerPass();
    expect(stops).toEqual([expect.objectContaining({ discardMemory: true })]);
    const box = await row();
    expect(box.status).toBe('stopped');
    expect((box.metadata as { stopReason?: string }).stopReason).toBe('folder_access_lost');
    // Its next pass ends the mount of the stopped box.
    await workerPass();
    expect(await recordedFolders()).toEqual(['/Audio']);
    expect(await pendingRow()).toBeNull();
    expect((await row()).metadata).not.toHaveProperty('driveRevocationSince');
  });

  test('one lost folder that stays does not keep another in the box', async () => {
    await boxHoldsLostFolder();
    guest.set('/drives/books', { mountPath: '/drives/books', volume: volumeName, readOnly: false, subdir: '/Books', state: 'mounted' });
    await db
      .update(sessionSandboxes)
      .set({ metadata: { driveMounts: [recorded('/Audio'), recorded('/Video'), recorded('/Books')] } })
      .where(eq(sessionSandboxes.sandboxId, SESSION));
    // Every try at the first folder is refused, its last one after the holders ended.
    detachRefusals = ['volume_busy', 'volume_busy', 'volume_busy'];
    await pass();
    expect(await recordedFolders()).toEqual(['/Audio', '/Video']);
    expect(await pendingRow()).not.toBeNull();
  });
});
