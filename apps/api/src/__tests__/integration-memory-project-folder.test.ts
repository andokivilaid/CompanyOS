/**
 * Integration test (real local DB, fake Drive volume): workspace memory of a
 * project with the flag `config_volume` on is the project folder's
 * `/Project/Memory` (Config Volume Plan P6.2). It is the layer `company`
 * (scope `company`), with the rights of the project folder
 * (drives/project-folder.ts): `read` with `project.file.read`, `write` with
 * `project.file.write` and `project.gitops.push`; the admin rule and stored
 * grants never reach it. Before the import made the folder it reads as
 * empty and refuses writes. A project with the flag off has no `company`
 * layer, as before. A session that does not mount the live folder is told
 * where workspace memory is, in /drives/README.md and in each turn.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, memoryThreadLoads, projectSessions, projectSpaces, projects, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { markProjectFolderMade } from '../drives/project-folder';
import { ensurePersonalFolder, ensureProjectDrive, sessionDriveNotes } from '../drives/service';
import { PROJECT_ACTIONS } from '../iam/actions';
import { createPage, layerView, listPages, pageIdOf } from '../memory/files';
import { resolveLayer, type Viewer } from '../memory/layers';
import { searchMemory } from '../memory/search';
import { sharedLayer } from '../memory/store-access';
import { deleteStorePage, saveStorePage } from '../memory/stores';
import { recordThreadLoad, threadUsage } from '../memory/thread-loads';
import { memoryTurnContext, personalTurnMemory } from '../memory/turn-context';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { config } from '../config';
import { db } from '../shared/db';
import { FakeVolume } from './helpers/memory-fake-volume';

// This lane has no Platinum key; the fake volume stands in for the Drive, which needs one.
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

// One workspace per account: each project has its own.
const ACCOUNTS = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()] as const;
const FLAGGED = crypto.randomUUID();
const UNIMPORTED = crypto.randomUUID();
const UNFLAGGED = crypto.randomUUID();
const PLAIN = crypto.randomUUID();
const LATE = crypto.randomUUID();
const CHANNELS = crypto.randomUUID();
const PROJECTS = [FLAGGED, UNIMPORTED, UNFLAGGED, PLAIN, LATE, CHANNELS];
const WRITER = crypto.randomUUID();
const READER = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
/** A project member with no repository file rights and no admin role. */
const NOBODY = crypto.randomUUID();
const MOUNTED_THREAD = crypto.randomUUID();
const UNMOUNTED_THREAD = crypto.randomUUID();
const UNFLAGGED_THREAD = crypto.randomUUID();
/** Sessions that mount no project folder. */
const UNIMPORTED_BARE = crypto.randomUUID();
const UNFLAGGED_BARE = crypto.randomUUID();
const PLAIN_THREAD = crypto.randomUUID();
const LATE_THREAD = crypto.randomUUID();
/** A My Kortix session (its personal turn) that does not mount the project folder. */
const MY_KORTIX_THREAD = crypto.randomUUID();
const TEAM_CHANNEL = crypto.randomUUID();
const CHANNEL_THREAD = crypto.randomUUID();
const UNMOUNTED_NOTE = 'This workspace’s memory is in its project folder (/Project/Memory), which this session does not mount. Do not use the repository memory/';
const MADE = { made_at: '2026-12-05T00:00:00.000Z', git_sha: 'a'.repeat(40) };
const ON = { experimental: { config_volume: true } };
const at = (projectId: string, accountId: string, metadata: Record<string, unknown>) => ({ projectId, accountId, metadata });
const flagged = at(FLAGGED, ACCOUNTS[0], { ...ON, project_folder: MADE });
const unimported = at(UNIMPORTED, ACCOUNTS[1], ON);
// The kill switch: imported, Channels on, then `config_volume` turned off.
const unflagged = at(UNFLAGGED, ACCOUNTS[2], { experimental: { drives: true, channels: true }, project_folder: MADE });
// A workspace that never had the flag: no import, Channels on.
const plain = at(PLAIN, ACCOUNTS[3], { experimental: { drives: true, channels: true } });
// The flag on; the import runs while a session that does not mount the folder is open.
const late = at(LATE, ACCOUNTS[4], ON);
// Imported, Channels on: a channel thread lists its channel's memory and the note.
const channels = at(CHANNELS, ACCOUNTS[5], { experimental: { config_volume: true, drives: true, channels: true }, project_folder: MADE });

type Rights = { admin?: boolean; read?: boolean; write?: boolean };
/** A project member with the project rights the project folder follows; `admin` may change the project. */
const person = (userId: string, rights: Rights): Viewer => ({
  userId,
  may: async (action) => (action === 'write' ? !!rights.admin : true),
  projectRights: async (action) => (action === PROJECT_ACTIONS.PROJECT_FILE_READ ? !!(rights.read || rights.write) : !!rights.write),
});
const writer = () => person(WRITER, { write: true });
const reader = () => person(READER, { read: true });
/** A project admin with no repository file rights: the admin rule stops at the project folder. */
const admin = () => person(ADMIN, { admin: true });
const nobody = () => person(NOBODY, {});
const volume = new FakeVolume();

beforeAll(async () => {
  setVolumeOpsForTests(volume);
  const user = (id: string) => sql`(${id}::uuid, ${`pf-memory-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`;
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ${sql.join([WRITER, READER, ADMIN, NOBODY].map(user), sql`, `)}`);
  await db.insert(accounts).values(ACCOUNTS.map((accountId) => ({ accountId, name: 'pf-memory' })));
  await db.insert(projects).values([flagged, unimported, unflagged, plain, late, channels].map((p) => ({ ...p, name: 'pf-memory', repoUrl: 'https://example.test/m.git' })));
  await db.insert(projectSessions).values([
    { sessionId: MOUNTED_THREAD, accountId: flagged.accountId, projectId: FLAGGED, branchName: 'm', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
    { sessionId: UNMOUNTED_THREAD, accountId: flagged.accountId, projectId: FLAGGED, branchName: 'u', createdBy: READER, agentName: 'worker', visibility: 'project' },
    { sessionId: UNFLAGGED_THREAD, accountId: unflagged.accountId, projectId: UNFLAGGED, branchName: 'f', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
    { sessionId: UNIMPORTED_BARE, accountId: unimported.accountId, projectId: UNIMPORTED, branchName: 'i', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
    { sessionId: UNFLAGGED_BARE, accountId: unflagged.accountId, projectId: UNFLAGGED, branchName: 'b', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
    { sessionId: PLAIN_THREAD, accountId: plain.accountId, projectId: PLAIN, branchName: 'p', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
    { sessionId: LATE_THREAD, accountId: late.accountId, projectId: LATE, branchName: 'l', createdBy: WRITER, agentName: 'mykortix', visibility: 'project' },
    { sessionId: MY_KORTIX_THREAD, accountId: flagged.accountId, projectId: FLAGGED, branchName: 'k', createdBy: WRITER, agentName: 'mykortix', visibility: 'project' },
  ]);
  await db.insert(projectSpaces).values({ spaceId: TEAM_CHANNEL, accountId: channels.accountId, projectId: CHANNELS, kind: 'channel', slug: 'team', name: 'team' });
  await db.insert(projectSessions).values({ sessionId: CHANNEL_THREAD, accountId: channels.accountId, projectId: CHANNELS, branchName: 'c', createdBy: WRITER, agentName: 'worker', spaceId: TEAM_CHANNEL, visibility: 'project' });
  const drive = await ensureProjectDrive(flagged.accountId, FLAGGED);
  // The writer's own My Kortix memory: the personal turn's index.
  volume.put(`${await ensurePersonalFolder(drive, WRITER)}/Memory/mykortix/tone.md`, '# Tone\n\nShort answers.\n');
  const unflaggedDrive = await ensureProjectDrive(unflagged.accountId, UNFLAGGED);
  await ensureProjectDrive(channels.accountId, CHANNELS);
  // The project folder as a session mounts it (`planSessionDrives`): `/Project` at /drives/project.
  const projectMount = (driveId: string) => ({ driveId, kind: 'project', mountPath: '/drives/project', readOnly: false, subdir: '/Project', role: 'drive' });
  await db.insert(sessionSandboxes).values([
    { sandboxId: crypto.randomUUID(), sessionId: MOUNTED_THREAD, accountId: flagged.accountId, projectId: FLAGGED, externalId: 'sandbox-pf-mounted', status: 'active', metadata: { driveMounts: [projectMount(drive.driveId)] } },
    { sandboxId: crypto.randomUUID(), sessionId: UNFLAGGED_THREAD, accountId: unflagged.accountId, projectId: UNFLAGGED, externalId: 'sandbox-pf-unflagged', status: 'active', metadata: { driveMounts: [projectMount(unflaggedDrive.driveId)] } },
  ]);
  // What the project folder import copied from git `memory/`.
  volume.put('/Project/Memory/MEMORY.md', '- [Conventions](conventions.md) — naming and review rules\n');
  volume.put('/Project/Memory/conventions.md', '# Conventions\n\nBranches are named after the ticket; reviews within a day.\n');
  volume.put('/Project/README.md', '# Repository readme\n\nNot memory.\n');
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  await db.delete(projects).where(sql`${projects.projectId} = ANY(${`{${PROJECTS.join(',')}}`}::uuid[])`);
  await db.delete(accounts).where(sql`${accounts.accountId} = ANY(${`{${ACCOUNTS.join(',')}}`}::uuid[])`);
  await db.execute(sql`DELETE FROM auth.users WHERE id = ANY(${`{${[WRITER, READER, ADMIN, NOBODY].join(',')}}`}::uuid[])`);
});

describe('a project with config_volume off', () => {
  test('imported, then the flag turned off: no workspace layer for anyone; search and the turn never read /Project/Memory', async () => {
    // The writer reads the flagged layer; the same person and rights get nothing here.
    await resolveLayer(flagged, 'company', writer());
    for (const viewer of [writer(), reader(), admin(), person(ADMIN, { admin: true, write: true })]) {
      await expect(resolveLayer(unflagged, 'company', viewer)).rejects.toMatchObject({ status: 404, code: 'memory_not_found' });
    }
    expect((await searchMemory(unflagged, writer(), { q: 'branches', limit: 20 })).hits).toEqual([]);
    // Channels (`chat`) is on, so the turn hook runs; a box that still mounts `/Project` lists no workspace memory with the flag off.
    expect((await memoryTurnContext(UNFLAGGED, UNFLAGGED_THREAD, WRITER))?.system ?? '').not.toContain('### Workspace');
  });

  test('never flagged: no workspace layer, even for a person with every project right', async () => {
    for (const viewer of [writer(), reader(), person(ADMIN, { admin: true, write: true })]) {
      await expect(resolveLayer(plain, 'company', viewer)).rejects.toMatchObject({ status: 404, code: 'memory_not_found' });
    }
    expect((await searchMemory(plain, writer(), { q: 'branches', limit: 20 })).hits).toEqual([]);
    expect((await memoryTurnContext(PLAIN, PLAIN_THREAD, WRITER))?.system ?? '').not.toContain('Workspace');
  });

  test('/drives/README.md and the turn name no project folder memory with the flag off, mounted or not', async () => {
    for (const session of [UNFLAGGED_THREAD, UNFLAGGED_BARE, PLAIN_THREAD]) {
      expect((await sessionDriveNotes(session)).text).not.toContain('does not mount');
    }
    for (const [project, session] of [[UNFLAGGED, UNFLAGGED_BARE], [PLAIN, PLAIN_THREAD]] as const) {
      expect((await memoryTurnContext(project, session, WRITER))?.system ?? '').not.toContain('does not mount');
    }
  });
});

describe('a flagged project the import made', () => {
  test('workspace memory is /Project/Memory with the project folder’s rights', async () => {
    const layer = await resolveLayer(flagged, 'company', writer());
    expect(layer).toMatchObject({ key: 'company', scope: 'company', spaceId: null, name: 'Workspace', root: '/Project/Memory', readOnly: false, canWrite: true });
    expect(await resolveLayer(flagged, 'company', reader())).toMatchObject({ root: '/Project/Memory', canWrite: false });
    // The admin rule stops at the project folder: an admin without file rights gets 404.
    await expect(resolveLayer(flagged, 'company', admin())).rejects.toMatchObject({ status: 404 });
    // A credential that carries no project rights (none passed) never reaches it.
    await expect(resolveLayer(flagged, 'company', { userId: WRITER, may: async () => true })).rejects.toMatchObject({ status: 404 });
  });

  test('its pages are the folder’s files, through the same Drive page code; the index is no page', async () => {
    const { pages } = await listPages(await resolveLayer(flagged, 'company', reader()));
    expect(pages.map((page) => [page.title, page.path, page.type])).toEqual([['Conventions', '/Project/Memory/conventions.md', 'other']]);
  });

  test('a writer’s page lands in /Project/Memory; a reader’s write is 403', async () => {
    const rel = await createPage(await resolveLayer(flagged, 'company', writer()), 'Writer', { type: 'decisions', title: 'Release train', body: 'Every Tuesday.' });
    expect(rel).toBe('decisions/release-train.md');
    expect(volume.files.get('/Project/Memory/decisions/release-train.md')?.text).toContain('# Release train\n\nEvery Tuesday.\n');
    await expect(createPage(await resolveLayer(flagged, 'company', reader()), 'Reader', { type: 'other', title: 'Nope' })).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  test('search reads it for whoever reads the project folder, and only for them', async () => {
    const hits = (await searchMemory(flagged, reader(), { q: 'branches', limit: 20 })).hits;
    expect(hits.map((hit) => [hit.title, hit.layer_key, hit.scope, hit.layer_name])).toEqual([['Conventions', 'company', 'company', 'Workspace']]);
    expect((await searchMemory(flagged, admin(), { q: 'branches', limit: 20 })).hits).toEqual([]);
  });

  test('the turn lists it at the session’s mount of the project folder; a session that does not mount it gets no list', async () => {
    const turn = (await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!;
    expect(turn.system).toContain('### Workspace: /drives/project/Memory/\n');
    expect(turn.system).toContain('- conventions (conventions.md)');
    expect(turn.system).not.toContain('MEMORY.md');
    expect(turn.system).not.toContain('README');
    expect(turn.loaded.map((layer) => [layer.layer_id, layer.scope])).toEqual([['company', 'company']]);
  });

  test('a wiki page deleted with Memory v2 is not listed after the flag goes off', async () => {
    const wiki = sharedLayer(flagged, await ensureProjectDrive(flagged.accountId, FLAGGED), null, true);
    await saveStorePage(wiki, 'retired-rule', 'Writer', { type: 'note', description: 'An old rule', body: 'Old.' });
    try {
      expect((await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!.system).toContain('retired-rule.md');
      await deleteStorePage(wiki, 'retired-rule');
      const { system } = (await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!;
      expect(system).toContain('- conventions (conventions.md)');
      expect(system).not.toContain('retired-rule');
    } finally {
      volume.files.delete('/Project/Memory/retired-rule.md');
    }
  });

  test('a turn of a session that does not mount it lists no file and says where workspace memory is; nothing is recorded as "Used memory"', async () => {
    const turn = (await memoryTurnContext(FLAGGED, UNMOUNTED_THREAD, READER))!;
    expect(turn.system).toContain(UNMOUNTED_NOTE);
    expect(turn.system).not.toContain('### Workspace');
    expect(turn.system).not.toContain('conventions');
    expect(turn.firstTurn).toBe(false);
    expect(turn.loaded).toEqual([]);
  });

  test('My Kortix’s personal turn: the same note before the person’s own index when it does not mount the folder; none when it does', async () => {
    const parts = await personalTurnMemory(FLAGGED, MY_KORTIX_THREAD, WRITER);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(`## Memory\n${UNMOUNTED_NOTE} for workspace memory: nobody reads it any more.`);
    expect(parts[1]).toContain('tone');
    const mounted = await personalTurnMemory(FLAGGED, MOUNTED_THREAD, WRITER);
    expect(mounted.join('\n')).not.toContain('does not mount');
    expect(mounted).toHaveLength(1);
  });

  test('a person whose rights give no read on the project folder: the layer (so its pages), search by layer and search all refuse', async () => {
    await expect(resolveLayer(flagged, 'company', nobody())).rejects.toMatchObject({ status: 404, code: 'memory_not_found' });
    await expect(searchMemory(flagged, nobody(), { q: 'branches', layer: 'company', limit: 20 })).rejects.toMatchObject({ status: 404, code: 'memory_not_found' });
    expect((await searchMemory(flagged, nobody(), { q: 'branches', limit: 20 })).hits.filter((hit) => hit.layer_key === 'company')).toEqual([]);
  });

  test('/drives/README.md: a session that mounts the project folder is told its Memory/; one that does not is told memory is out of reach, never the repository memory/', async () => {
    const mounted = (await sessionDriveNotes(MOUNTED_THREAD)).text;
    expect(mounted).toContain('/drives/project is the workspace’s project folder: the workspace’s memory in Memory/');
    expect(mounted).not.toContain('does not mount');
    const unmounted = (await sessionDriveNotes(UNMOUNTED_THREAD)).text;
    expect(unmounted).toContain('This workspace’s memory is in its project folder (/Project/Memory), which this session does not mount. Do not use the repository memory/');
    expect(unmounted).not.toContain('is the workspace’s project folder');
  });

  // The fake volume lists any folder as empty, so this pins the API behavior only; the Platinum run proves a missing folder (PR body).
  test('no file under /Project/Memory after the import: the layer is empty, and the first write lands at its root', async () => {
    const saved = [...volume.files.entries()].filter(([path]) => path.startsWith('/Project/Memory/'));
    for (const [path] of saved) volume.files.delete(path);
    try {
      const layer = await resolveLayer(flagged, 'company', writer());
      expect((await listPages(layer)).pages).toEqual([]);
      expect((await layerView(layer)).counts.other).toBe(0);
      expect(await createPage(layer, 'Writer', { type: 'other', title: 'First fact' })).toBe('first-fact.md');
      expect([...volume.files.keys()].filter((path) => path.startsWith('/Project/Memory/'))).toEqual(['/Project/Memory/first-fact.md']);
    } finally {
      volume.files.delete('/Project/Memory/first-fact.md');
      for (const [path, file] of saved) volume.files.set(path, file);
    }
  });

  test('"Used memory" shows the workspace pages only to a person who reads the project folder', async () => {
    await recordThreadLoad(MOUNTED_THREAD, (await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!.loaded);
    expect((await db.select().from(memoryThreadLoads).where(eq(memoryThreadLoads.sessionId, MOUNTED_THREAD))).length).toBe(1);
    // The route's check (`project-memory.ts`): the viewer opens the `company` layer.
    const mayRead = (viewer: Viewer) => () => resolveLayer(flagged, 'company', viewer).then(() => true, () => false);
    const usage = await threadUsage(MOUNTED_THREAD, READER, mayRead(reader()));
    expect(usage.layers.map((layer) => [layer.layer_key, layer.scope, layer.pages.map((p) => p.page_id).includes(pageIdOf('company', 'conventions.md'))])).toEqual([['company', 'company', true]]);
    expect((await threadUsage(MOUNTED_THREAD, ADMIN, mayRead(admin()))).layers).toEqual([]);
    expect((await threadUsage(MOUNTED_THREAD, NOBODY, mayRead(nobody()))).layers).toEqual([]);
  });
});

describe('a flagged project the import has not made yet', () => {
  test('a session that does not mount the project folder is told nothing about it: the folder is not live', async () => {
    expect((await sessionDriveNotes(UNIMPORTED_BARE)).text).not.toContain('does not mount');
    expect((await memoryTurnContext(UNIMPORTED, UNIMPORTED_BARE, WRITER))?.system ?? '').not.toContain('does not mount');
  });

  test('the import runs while a session is open: its next turn, and a My Kortix personal turn, say where workspace memory is', async () => {
    expect(await memoryTurnContext(LATE, LATE_THREAD, WRITER)).toBeNull();
    expect(await personalTurnMemory(LATE, LATE_THREAD, WRITER)).toEqual([]);
    await markProjectFolderMade(LATE, 'b'.repeat(40));
    const turn = (await memoryTurnContext(LATE, LATE_THREAD, WRITER))!;
    expect(turn.system).toContain(UNMOUNTED_NOTE);
    expect(turn.loaded).toEqual([]);
    expect((await personalTurnMemory(LATE, LATE_THREAD, WRITER)).join('\n')).toContain(UNMOUNTED_NOTE);
  });

  test('reads as empty memory, never another file in /Project/Memory, and refuses a write until the import ran', async () => {
    const drive = await ensureProjectDrive(unimported.accountId, UNIMPORTED);
    // A file someone put there before the import: not workspace memory (the import refuses `project_folder_taken`).
    volume.put('/Project/Memory/stray.md', '# Stray\n\nbranches\n');
    try {
      const layer = await resolveLayer(unimported, 'company', writer());
      expect(layer).toMatchObject({ root: '/Project/Memory', canWrite: false, drive: { driveId: drive.driveId } });
      expect((await listPages(layer)).pages).toEqual([]);
      expect((await searchMemory(unimported, writer(), { q: 'branches', limit: 20 })).hits).toEqual([]);
      await expect(createPage(layer, 'Writer', { type: 'other', title: 'Too early' })).rejects.toMatchObject({ status: 409, code: 'project_folder_not_imported' });
      expect(volume.files.has('/Project/Memory/too-early.md')).toBe(false);
      // Who reads it follows the project folder's rights even before the import.
      await expect(resolveLayer(unimported, 'company', admin())).rejects.toMatchObject({ status: 404 });
    } finally {
      volume.files.delete('/Project/Memory/stray.md');
    }
  });
});

describe('a channel thread in an imported project, without the project folder mount', () => {
  test('its turn lists the channel’s memory after the note, and its first turn records the channel layer as "Used memory"', async () => {
    const turn = (await memoryTurnContext(CHANNELS, CHANNEL_THREAD, WRITER))!;
    expect(turn.system).toContain(UNMOUNTED_NOTE);
    expect(turn.system).toContain('### #team: not mounted in this thread');
    expect(turn.system.indexOf(UNMOUNTED_NOTE)).toBeLessThan(turn.system.indexOf('### #team'));
    expect(turn.system).not.toContain('### Workspace');
    expect(turn.firstTurn).toBe(true);
    expect(turn.loaded.map((layer) => [layer.layer_id, layer.scope])).toEqual([[TEAM_CHANNEL, 'channel']]);
  });
});

describe('with config_one_tree on, workspace memory is /Memory', () => {
  const ONE = { experimental: { config_volume: true, path_access: true, config_one_tree: true } };
  const moved = { ...flagged, metadata: { ...ONE, project_folder: MADE } };
  const fresh = { ...unimported, metadata: ONE };

  test('the layer, its pages, search and the turn read /Memory, never the backup in /Project/Memory', async () => {
    volume.put('/Memory/release.md', '# Release\n\nEvery branch ships on Tuesday.\n');
    await db.update(projects).set({ metadata: moved.metadata }).where(eq(projects.projectId, FLAGGED));
    await db.execute(sql`update kortix.session_sandboxes set metadata = jsonb_set(jsonb_set(metadata, '{driveMounts,0,subdir}', '"/Memory"'), '{driveMounts,0,mountPath}', '"/drives/memory"') where session_id = ${MOUNTED_THREAD}`);
    expect(await resolveLayer(moved, 'company', writer())).toMatchObject({ key: 'company', name: 'Workspace', root: '/Memory', canWrite: true });
    expect(await resolveLayer(moved, 'company', reader())).toMatchObject({ root: '/Memory', canWrite: false });
    await expect(resolveLayer(moved, 'company', nobody())).rejects.toMatchObject({ status: 404 });
    const { pages } = await listPages(await resolveLayer(moved, 'company', reader()));
    expect(pages.map((page) => page.path)).toEqual(['/Memory/release.md']);
    expect((await searchMemory(moved, reader(), { q: 'branch', limit: 20 })).hits.map((hit) => hit.title)).toEqual(['Release']);
    const turn = (await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!;
    expect(turn.system).toContain('### Workspace: /drives/memory/\n- release (release.md)');
    expect((await memoryTurnContext(FLAGGED, UNMOUNTED_THREAD, READER))!.system).toContain('This workspace’s memory is in its Files folder /Memory, which this session does not mount.');
  });

  test('a workspace that never had a project folder writes its memory at once: no import opens it', async () => {
    await db.update(projects).set({ metadata: ONE }).where(eq(projects.projectId, UNIMPORTED));
    expect(await resolveLayer(fresh, 'company', writer())).toMatchObject({ root: '/Memory', readOnly: false, canWrite: true });
    await createPage(await resolveLayer(fresh, 'company', writer()), 'Writer', { type: 'other', title: 'First page', body: 'Synthetic.' });
    expect([...volume.files.keys()]).toContain('/Memory/first-page.md');
  });
});
