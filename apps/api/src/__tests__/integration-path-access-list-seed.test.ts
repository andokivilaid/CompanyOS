/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the default "Can list" rows (Drive-style Access Plan, decision AD82).
 *
 * - The operator's switch writes them: everyone in the workspace at "Can
 *   list" on `/Config` and on each ordinary top-level Files folder (never a
 *   person's own folder, `/Project`, a Space's, an agent's or a Bot's, never
 *   a file), and `list: true` in the seed marker.
 * - A workspace switched before AD82 gets them from the one-time step
 *   (`seedListAccess`, `scripts/path-access-seed.ts --list-access`): a dry
 *   run counts and writes nothing; the apply writes the rows and the marker;
 *   a second apply adds nothing.
 * - What a person chose stays: a manager's "No access" (the row removed) is
 *   not written again by a later seed, and a higher general level on
 *   `/Config` stays as it is.
 *
 * - A listing at "Can list" names an entry and nothing of its content: no
 *   size, no time, and not whether it has sharing of its own.
 *
 * The Drive's top level is a stub (the fake serves config volumes only).
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { sql, eq } = await import('drizzle-orm');
const { connectorProjectPolicies, projects, serviceAccounts } = await import('@kortix/db');
const { createAccountToken } = await import('../repositories/account-tokens');
const { actorForUser, tokenCredential } = await import('../iam/actor');
const { usableDriveAgents } = await import('../drives/agent-drives');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { LISTS } = await import('./helpers/path-access-seed-world');
const { upsertResourceGrant } = await import('../iam');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { db } = await import('../shared/db');
const { runWithContext } = await import('../lib/request-context');
const { stageSnapshot } = await import('../lib/server-timing');
const driveService = await import('../drives/service');
const volumes = await import('../drives/volumes');
const { seedListAccess, seedPathAccess } = await import('../projects/path-access-seed');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { pathAccessListOf, setConfigGrant } = await import('../iam/path-access');

const world = pathAccessSeedWorld('kortix-list-seed-');
const { fx, workspaceAt, metadataOf, generalRows } = world;

/** The Drive's top level, as storage lists it: two ordinary folders, a file and the folders that take no general access row. */
const STAMP = 1_765_000_000;
const TOP = ['/Sales', '/Research', '/Users', '/Project', '/Spaces', '/Agents', '/Bots', '/Channels', '/Company'].map((path) => ({ path, type: 'dir' as const, size: 4096, mtime: STAMP }));
const ENTRIES = [...TOP, { path: '/notes.md', type: 'file' as const, size: 4, mtime: STAMP }];
/** What `/Sales` holds. */
const SALES = [{ path: '/Sales/plan.md', type: 'file' as const, size: 120, mtime: STAMP }];

const spies: Array<{ mockRestore(): void }> = [];
beforeAll(async () => {
  await world.setup('integration-path-access-list-seed');
  // A Drive with a volume whose top level is ENTRIES: the seed lists it once per workspace.
  spies.push(spyOn(driveService, 'readDriveVolume').mockImplementation(async (_drive, op) => op({} as never)));
  spies.push(spyOn(volumes, 'listVolumeFiles').mockImplementation(async (_volume, path) => (path === '/Sales' ? SALES : ENTRIES) as never));
});
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  await world.teardown();
});

/** The "Can list" rows of `w`: the config row(s) at `/Config` and the Files rows, as `path source`, sorted. */
async function listRows(w: Workspace): Promise<{ config: string[]; files: string[] }> {
  const config = (await generalRows(w)).filter((r) => r.who === 'workspace' && r.level === 'list').map((r) => `${r.path} ${r.source}`);
  const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
  const files = (await driveService.listFolderListRows(drive)).map((r) => `${r.path} ${r.source}`).sort();
  return { config, files };
}

/** Make `w` a workspace switched before AD82: no "Can list" row, no `list` in the seed marker. */
async function beforeListLevel(w: Workspace): Promise<void> {
  await db.execute(sql`
    delete from kortix.role_assignments ra using kortix.roles r
     where r.role_id = ra.role_id and r.key = 'folder-lister' and ra.scope_id::text = ${w.projectId}`);
  await db
    .update(projects)
    .set({ metadata: sql`jsonb_set(${projects.metadata}, '{path_access_seed}', (${projects.metadata} -> 'path_access_seed') - 'list')` })
    .where(eq(projects.projectId, w.projectId));
}

const rowOf = async (w: Workspace) => (await loadProjectRow(w.projectId))!;

describe('the default "Can list" rows (AD82)', () => {
  test("the operator's switch writes them on /Config and each ordinary top-level folder, and marks the workspace", async () => {
    const w = await workspaceAt('seeded');
    await driveService.ensureProjectDrive(w.accountId, w.projectId);
    // The drive existed before the switch in a real workspace: run the step on it now that it has one.
    await beforeListLevel(w);
    await seedPathAccess(await rowOf(w));
    expect(await listRows(w)).toEqual({ config: ['/Config seed'], files: ['/Research seed', '/Sales seed'] });
    expect(pathAccessListOf(await metadataOf(w))).toBe(true);
  });

  test('a workspace switched before AD82: the dry run counts and writes nothing; the apply writes the rows; a second apply adds nothing', async () => {
    const w = await workspaceAt('seeded');
    await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await beforeListLevel(w);
    expect(await listRows(w)).toEqual({ config: [], files: [] });

    const dry = await seedListAccess(await rowOf(w), { apply: false });
    expect(dry).toEqual({ config: 'added', filesAdded: 2, filesKept: 0, applied: false });
    expect(await listRows(w)).toEqual({ config: [], files: [] });
    expect(pathAccessListOf(await metadataOf(w))).toBe(false);

    const applied = await seedListAccess(await rowOf(w));
    expect(applied).toEqual({ config: 'added', filesAdded: 2, filesKept: 0, applied: true });
    expect(await listRows(w)).toEqual({ config: ['/Config seed'], files: ['/Research seed', '/Sales seed'] });
    expect(pathAccessListOf(await metadataOf(w))).toBe(true);

    const again = await seedListAccess(await rowOf(w));
    expect(again).toEqual({ config: 'kept', filesAdded: 0, filesKept: 2, applied: true });
    expect(await listRows(w)).toEqual({ config: ['/Config seed'], files: ['/Research seed', '/Sales seed'] });
  });

  test('a manager\'s "No access" stays through a later seed; a higher general level on /Config stays', async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await beforeListLevel(w);
    await seedListAccess(await rowOf(w));
    // "No access" on /Sales: the row removed, as DELETE /v1/drives/:id/access/:grantId does.
    const sales = (await driveService.listFolderListRows(drive)).find((r) => r.path === '/Sales')!;
    await driveService.removeFolderGrant(drive, sales.grantId);
    await seedPathAccess(await rowOf(w));
    expect((await listRows(w)).files).toEqual(['/Research seed']);

    // A workspace whose /Config row for everyone is read already: the step keeps it.
    const v = await workspaceAt('seeded');
    await driveService.ensureProjectDrive(v.accountId, v.projectId);
    await beforeListLevel(v);
    await setConfigGrant({ accountId: v.accountId, projectId: v.projectId, path: '/Config', principal: { type: 'project', id: v.projectId }, level: 'read', source: 'manual', grantedBy: v.owner });
    const before = (await generalRows(v)).filter((r) => r.who === 'workspace' && r.path === '/Config');
    expect(before).toEqual([{ who: 'workspace', path: '/Config', level: 'read', source: 'manual' }]);
    const kept = await seedListAccess(await rowOf(v));
    expect(kept.config).toBe('kept');
    expect((await generalRows(v)).filter((r) => r.who === 'workspace' && r.path === '/Config')).toEqual(before);
  });

  test('a listing at "Can list" names each entry and nothing of its content: no size, no time; a reader sees both', async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await beforeListLevel(w);
    await seedListAccess(await rowOf(w));
    const member = await personWithId(w, { actions: ['project.read'] }, 'lister');
    const ls = async (as: Workspace, path: string) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent(path)}`);
      expect(r.status).toBe(200);
      return (r.body.entries as Array<{ path: string; access: string; size: number; mtime: number }>)
        .filter((e) => ['/Sales', '/Sales/plan.md'].includes(e.path))
        .map(({ path, access, size, mtime }) => ({ path, access, size, mtime }));
    };
    const as = fx.as(w, member.bearer);
    expect(await ls(as, '/')).toEqual([{ path: '/Sales', access: 'list', size: 0, mtime: 0 }]);
    expect(await ls(as, '/Sales')).toEqual([{ path: '/Sales/plan.md', access: 'list', size: 0, mtime: 0 }]);
    expect(await ls(w, '/Sales')).toEqual([{ path: '/Sales/plan.md', access: 'manage', size: 120, mtime: STAMP }]);

    // A share of /Sales with another person: the listed entry does not say that it has sharing of its own; a reader's does.
    const other = await personWithId(w, { actions: ['project.read'] }, 'other');
    await driveService.shareFolderWithPeople({ drive, path: '/Sales', principal: { type: 'user', id: other.userId }, level: 'read', grantedBy: w.owner });
    const shared = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files?path=/`);
      return (r.body.entries as Array<{ path: string; access: string; shared?: boolean }>).filter((e) => e.path === '/Sales').map(({ access, shared }) => ({ access, shared }));
    };
    expect(await shared(as)).toEqual([{ access: 'list', shared: undefined }]);
    expect(await shared(fx.as(w, other.bearer))).toEqual([{ access: 'read', shared: true }]);
  });

  test('a folder made again by a person who may only write it does not bring back the "Can list" a manager removed; a new folder of the owner starts at "Can list"', async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await beforeListLevel(w);
    await seedListAccess(await rowOf(w));
    const writer = await personWithId(w, { actions: ['project.read'] }, 'writer');
    await driveService.shareFolderWithPeople({ drive, path: '/Sales', principal: { type: 'user', id: writer.userId }, level: 'write', grantedBy: w.owner });
    const sales = (await driveService.listFolderListRows(drive)).find((r) => r.path === '/Sales')!;
    await driveService.removeFolderGrant(drive, sales.grantId);
    // Storage takes the folder marker as new (the marker was deleted, or never there).
    const writes = [spyOn(driveService, 'writeDriveVolume').mockImplementation(async (_drive, op) => op({} as never)), spyOn(volumes, 'writeVolumeFile').mockImplementation(async () => undefined as never)];
    try {
      const mkdir = (as: Workspace, path: string) => call(as, 'POST', `/v1/drives/${drive.driveId}/files/mkdir`, { path });
      expect((await mkdir(fx.as(w, writer.bearer), '/Sales')).status).toBe(200);
      expect((await listRows(w)).files).toEqual(['/Research seed']);
      expect((await mkdir(w, '/Ops')).status).toBe(200);
      expect((await listRows(w)).files).toEqual(['/Ops seed', '/Research seed']);
    } finally {
      for (const spy of writes) spy.mockRestore();
    }
  });

  test('a folder whose only sharing is a "Can list" row moves or goes only with manage: a person who may write it gets 403, the owner deletes it and its row', async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await beforeListLevel(w);
    await seedListAccess(await rowOf(w));
    const writer = await personWithId(w, { actions: ['project.read'] }, 'writer');
    await driveService.shareFolderWithPeople({ drive, path: '/Sales', principal: { type: 'user', id: writer.userId }, level: 'write', grantedBy: w.owner });
    await driveService.setFolderListRow(drive, '/Sales/Q4', { grantedBy: w.owner, source: 'manual' });
    const rowsAt = async () => (await driveService.listFolderListRows(drive)).map((r) => r.path).filter((p) => p.startsWith('/Sales/'));
    const removes = spyOn(volumes, 'removeVolumeFile').mockImplementation(async () => undefined as never);
    const moves = spyOn(driveService, 'moveDriveFolder').mockImplementation(async () => 0);
    try {
      const as = fx.as(w, writer.bearer);
      expect((await call(as, 'DELETE', `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent('/Sales/Q4')}&recursive=true`)).status).toBe(403);
      expect((await call(as, 'POST', `/v1/drives/${drive.driveId}/files/move`, { from: '/Sales/Q4', to: '/Sales/Q5' })).status).toBe(403);
      expect([removes.mock.calls.length, moves.mock.calls.length, await rowsAt()]).toEqual([0, 0, ['/Sales/Q4']]);
      expect((await call(w, 'DELETE', `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent('/Sales/Q4')}&recursive=true`)).status).toBe(204);
      expect([removes.mock.calls.length, await rowsAt()]).toEqual([1, []]);
    } finally {
      removes.mockRestore();
      moves.mockRestore();
    }
  });

  test("a person reads a folder through an agent they may use only while the agent's own rules read Files; an agent's workspace key reads no other agent's folder (AD83)", async () => {
    const w = await workspaceAt('seeded');
    const drive = await driveService.ensureProjectDrive(w.accountId, w.projectId);
    await beforeListLevel(w);
    await seedListAccess(await rowOf(w));
    const writerAgent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'writer' });
    await driveService.setFolderGrant({ drive, path: '/Sales', principal: { type: 'agent', id: writerAgent }, level: 'read', grantedBy: w.owner });
    const top = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files?path=/`);
      expect(r.status).toBe(200);
      return (r.body.entries as Array<{ path: string; access: string }>).filter((e) => ['/Sales', '/Research'].includes(e.path)).map((e) => `${e.path}:${e.access}`).sort();
    };
    const person = await personWithId(w, { actions: ['project.read', 'project.agent.read'] }, 'member');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'writer', principalType: 'member', principalId: person.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const member = fx.as(w, person.bearer);
    expect(await top(member)).toEqual(['/Research:list', '/Sales:read']);
    const [rule] = await db.insert(connectorProjectPolicies).values({ projectId: w.projectId, match: 'kortix.drives.files.content.get', action: 'block', position: 0 }).returning();
    expect(await top(member)).toEqual(['/Research:list', '/Sales:list']);
    await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.policyId, rule!.policyId));
    expect(await top(member)).toEqual(['/Research:list', '/Sales:read']);
    // An agent whose identity is disabled authenticates and reads nothing: nothing is read through it either.
    await db.update(serviceAccounts).set({ status: 'disabled' }).where(eq(serviceAccounts.serviceAccountId, writerAgent));
    expect(await top(member)).toEqual(['/Research:list', '/Sales:list']);
    await db.update(serviceAccounts).set({ status: 'active' }).where(eq(serviceAccounts.serviceAccountId, writerAgent));
    expect(await top(member)).toEqual(['/Research:list', '/Sales:read']);

    // The workspace key of `reader`, another agent: it acts as its agent and uses none. (An unbound key keeps the admin
    // reach its IAM gives it in Files, so the decision is asserted where AD83 makes it, for the key's own actor.)
    const key = await createAccountToken({
      accountId: w.accountId,
      userId: w.owner,
      projectId: w.projectId,
      name: 'synthetic-agent-key',
      agentGrant: { agent: 'reader', permissions: LISTS.reader!, connectors: [], env: [], apps: [] },
      serviceAccountId: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' }),
    });
    const keyActor = { userId: w.owner, accountId: w.accountId, credential: await tokenCredential(key.tokenId, w.accountId, null), ctx: {} };
    expect(keyActor.credential.kind).toBe('agent_session');
    expect(await usableDriveAgents(keyActor, w.projectId, { person: true })).toEqual([]);
    expect(await usableDriveAgents(await actorForUser(person.userId, w.accountId), w.projectId, { person: true })).toEqual(['writer']);
    // The agents and their rules come from one read of the manifest. Measured here (2026-12-25): 13 statements before, 11 after.
    const personActor = await actorForUser(person.userId, w.accountId);
    const statements = await runWithContext('GET', '/usable-agents', async () => {
      await usableDriveAgents(personActor, w.projectId, { person: true });
      return stageSnapshot().db?.count ?? 0;
    });
    expect(statements).toBeGreaterThan(0);
    expect(statements).toBeLessThanOrEqual(11);
    // A personal token whose row carries an agent grant (and no session) acts for that grant, not as its person.
    const granted = await createAccountToken({
      accountId: w.accountId,
      userId: person.userId,
      projectId: w.projectId,
      name: 'synthetic-agent-grant-token',
      agentGrant: { agent: 'writer', permissions: [], connectors: [], env: [], apps: [] },
    });
    const grantedActor = { userId: person.userId, accountId: w.accountId, credential: await tokenCredential(granted.tokenId, w.accountId, null), ctx: {} };
    expect(grantedActor.credential.kind).toBe('pat');
    expect(await usableDriveAgents(grantedActor, w.projectId, { person: true })).toEqual([]);
    // Over HTTP it reaches no Files at all: it acts for its agent grant, and no session scopes it. The person's own token does.
    const filesRoot = (bearer: string) => call(fx.as(w, bearer), 'GET', `/v1/drives/${drive.driveId}/files?path=/`);
    expect((await filesRoot(granted.secretKey)).status).toBe(404);
    const own = await createAccountToken({ accountId: w.accountId, userId: person.userId, projectId: w.projectId, name: 'synthetic-person-token' });
    expect((await filesRoot(own.secretKey)).status).toBe(200);
    // Nor its person's artifacts or goals, whatever its grant lists.
    const wide = await createAccountToken({
      accountId: w.accountId,
      userId: person.userId,
      projectId: w.projectId,
      name: 'synthetic-agent-grant-wide',
      agentGrant: { agent: 'writer', permissions: ['project.artifact.read', 'project.goal.read'], connectors: [], env: [], apps: [] },
    });
    await db.update(projects).set({ metadata: sql`jsonb_set(${projects.metadata}, '{experimental,goals}', 'true')` }).where(eq(projects.projectId, w.projectId));
    const surfaces = async (bearer: string) => [
      (await call(fx.as(w, bearer), 'GET', `/v1/projects/${w.projectId}/artifacts`)).status,
      (await call(fx.as(w, bearer), 'GET', `/v1/projects/${w.projectId}/goals`)).status,
    ];
    expect(await surfaces(wide.secretKey)).toEqual([404, 404]);
    expect((await surfaces(own.secretKey)).map((status) => status === 404)).toEqual([false, false]);
  });
});
