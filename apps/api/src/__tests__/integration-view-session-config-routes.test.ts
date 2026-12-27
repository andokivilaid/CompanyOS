/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): an agent session's config routes in
 * view mode (Drive-style Access Plan A4.5, owner decision M1, round 3).
 *
 * M1 makes git admin-only: in view mode a session never gets the repository
 * (its row holds `repository_access: false` and the view marker, as session
 * create stores it). It keeps the config API: a config read or write at the
 * config volume head is decided by its level on each path (AD2, A7.x, Q5):
 * write saves, read suggests (202 held), none answers 404. Everything that
 * reads git, and every file that is no config (workspace content), keeps
 * 403 `session_repository_access_denied` with reason `git_needs_manage`.
 * With the flag off a session without repository access is refused, as
 * today.
 *
 * The sessions' agent `worker` holds, by config grants: write on
 * `/Config/agents/b.yaml`, read on `/Config/skills`, nothing on `/Config`. Workspace
 * content on the config volume (`memory/`, `apps/<name>/`) is the
 * repository's: a session in view mode never gets its names, hashes or
 * patches from a config version, a `/Config` grant included, and a revert
 * that would touch it is refused. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { allowConfigGrants, storeGrant } = await import('./helpers/path-access-fixtures');
const { eq } = await import('drizzle-orm');
const { configVolumes, connectorPolicies, connectors, drives, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { ensureProjectDrive, setFolderGrant } = await import('../drives/service');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { app } = await import('../index');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-view-session-config-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-view-session-config-routes');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  fx.remove();
});

/** The session metadata session create stores in view mode (M1). */
const VIEW_SESSION = { repository_access: false, repository_access_view: true };
/** The agent's list: every config action, and the git read (view mode refuses git whatever the list holds). */
const LIST = ['project.file.read', 'project.file.write', 'project.agent.write', 'project.config.automerge', 'project.gitops.read'];
/** {@link LIST} without the git read: with the flag off such a session has no repository access. */
const NO_GIT = LIST.filter((action) => action !== 'project.gitops.read');

const agentFile = (name: string) => `agents:\n  ${name}:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
const CONFIG: Record<string, string> = {
  'kortix.yaml': 'default_agent: worker\nimports:\n  - agents/\nproject:\n  name: Synthetic\n',
  'agents/worker.yaml': agentFile('worker'),
  'agents/b.yaml': agentFile('b'),
  'skills/triage/SKILL.md': '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n',
  'workflows/daily.md': '# Daily\n',
};
/** Workspace content on the volume: no config path. */
const CONTENT = { 'memory/notes.md': '# Synthetic notes\n' };

/** A workspace served from its config volume, automerge on; `view`: `path_access` on and seeded (view mode). */
async function workspace(view: boolean, opts: { reads?: string[] } = {}): Promise<Workspace> {
  const w = await fx.workspace('on', { main: CONFIG, volume: { ...CONFIG, ...CONTENT } });
  const experimental = { config_volume: true, change_request_automerge: true, ...(view ? { path_access: true } : {}) };
  const seed = view ? { path_access_seed: { version: 'synthetic', at: new Date().toISOString() } } : {};
  await db.update(projects).set({ metadata: { experimental, ...seed } }).where(eq(projects.projectId, w.projectId));
  const worker = { type: 'service_account' as const, id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) };
  await storeGrant(w, 'config', '/Config/agents/b.yaml', worker, 'write');
  await storeGrant(w, 'config', '/Config/skills', worker, 'read');
  for (const top of opts.reads ?? []) await storeGrant(w, 'config', top, worker, 'read');
  return w;
}

/** Land `files` as another writer (a sandbox, the import) saves them: a new version, and the workspace's head moved to it. */
async function landed(w: Workspace, files: Record<string, string>): Promise<string> {
  const id = fake.land(`vol_${w.label.replace(/[^a-z0-9]/g, '')}`, files);
  await db.update(configVolumes).set({ headVersionId: id }).where(eq(configVolumes.projectId, w.projectId));
  return id;
}
/** A version another writer lands (a sandbox, the import): workspace content and an agent file in one version. */
const MIXED = { 'memory/x.md': '# Synthetic memory\n', 'apps/a/index.html': '<p>synthetic app</p>\n', 'agents/b.yaml': agentFile('b').replace('Synthetic.', 'Mixed edit.') };
const isContent = (path: string) => path.startsWith('memory') || path.startsWith('apps/');

const push = (w: Workspace, token: string, path: string, content: string) =>
  call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: a change', files: [{ path, content }], removes: [] });

async function get(w: Workspace, token: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`/v1/projects/${w.projectId}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = (res.headers.get('content-type') ?? '').includes('json') ? ((await res.json()) as Record<string, unknown>) : {};
  return { status: res.status, body };
}

/** The workspace's Drive (an empty fake volume), and one request of `token` on its Files routes. */
async function filesOf(w: Workspace) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  fake.volumes.set(volume, new Map([['', new Map()]]));
  fake.storesDriveWrites = true;
  return async (token: string, method: string, path: string, body?: string, json?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await app.request(`/v1/drives/${drive.driveId}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json ? { 'content-type': 'application/json' } : {}) },
      ...(json ? { body: JSON.stringify(json) } : body !== undefined ? { body } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };
}
const at = (path: string) => `files/content?path=${encodeURIComponent(path)}`;
const shareWithWorker = async (w: Workspace, path: string, level: 'read' | 'write') =>
  setFolderGrant({
    drive: await ensureProjectDrive(w.accountId, w.projectId),
    path,
    principal: { type: 'agent', id: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }) },
    level,
    grantedBy: w.owner,
    source: 'manual',
  });

/** The answer of a refused repository request: status, code, reason. */
const refusal = async (w: Workspace, token: string, path: string) => {
  const { status, body } = await get(w, token, path);
  return [status, body.code, body.reason];
};
const GIT_NEEDS_MANAGE = [403, 'session_repository_access_denied', 'git_needs_manage'];

describe('view mode: a session keeps the config API at its level; git and workspace content stay refused (M1)', () => {
  test('config push: write on /Config/agents/b.yaml saves (200), read on /Config/skills suggests (202 held), none on /Config saves nothing', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const write = await push(w, s.bearer.token, 'agents/b.yaml', agentFile('b').replace('Synthetic.', 'Edited.'));
    expect([write.status, write.body.status]).toEqual([200, 'applied']);
    const read = await push(w, s.bearer.token, 'skills/triage/SKILL.md', '---\nname: triage\ndescription: edited\n---\n');
    expect([read.status, read.body.status]).toEqual([202, 'held']);
    // None: nothing is saved, and the answer holds no content of the file. The write path holds an agent's change at
    // any level below write for a person (`config_level_insufficient`), as it does for every seeded agent session.
    const none = await push(w, s.bearer.token, 'workflows/daily.md', '# Edited\n');
    expect([none.status, none.body.status, (none.body.reason as { code?: string } | undefined)?.code]).toEqual([202, 'held', 'config_level_insufficient']);
    expect(JSON.stringify(none.body)).not.toContain('# Daily');
    expect(fx.fileAtHead(w, 'workflows/daily.md')).toBe('# Daily\n');
  });

  test('Files saves as the push does: write on /Config/agents/b.yaml saves (200), read on /Config/skills suggests (202 held), none on /Config answers 404; a move and a delete follow the level', async () => {
    const w = await workspace(true);
    const files = await filesOf(w);
    const { bearer } = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const edited = agentFile('b').replace('Synthetic.', 'Edited in Files.');
    const write = await files(bearer.token, 'PUT', at('/Config/agents/b.yaml'), edited);
    expect([write.status, write.body.path, fx.fileAtHead(w, 'agents/b.yaml')]).toEqual([200, '/Config/agents/b.yaml', edited]);
    const head = fx.headOf(w);
    const read = await files(bearer.token, 'PUT', at('/Config/skills/triage/SKILL.md'), '---\nname: triage\ndescription: edited\n---\n');
    expect([read.status, read.body.status]).toEqual([202, 'held']);
    const none = await files(bearer.token, 'PUT', at('/Config/workflows/daily.md'), '# Edited\n');
    const missing = await files(bearer.token, 'PUT', at('/Config/workflows/absent.md'), '# Edited\n');
    expect([none.status, missing.status]).toEqual([404, 404]);
    expect((await files(bearer.token, 'DELETE', `files?path=${encodeURIComponent('/Config/workflows/daily.md')}`)).status).toBe(404);
    const moved = await files(bearer.token, 'POST', 'files/move', undefined, { from: '/Config/workflows/daily.md', to: '/Config/workflows/moved.md' });
    expect(moved.status).toBe(404);
    expect((await files(bearer.token, 'DELETE', `files?path=${encodeURIComponent('/Config/skills/triage')}&recursive=true`)).status).not.toBe(204);
    expect(fx.headOf(w)).toBe(head);
  });

  test('a Files save never writes workspace content, a /Config grant included, and names none of it', async () => {
    const w = await workspace(true, { reads: ['/Config'] });
    const files = await filesOf(w);
    const { bearer } = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const head = fx.headOf(w);
    const saved = async (path: string) => {
      const { status, body } = await files(bearer.token, 'PUT', at(path), '# Synthetic edit\n');
      return { status, body: JSON.parse(JSON.stringify(body).replaceAll(path, '<path>')) as unknown };
    };
    // A path that is there and one that is not get the same refusal.
    const there = await saved('/Config/memory/notes.md');
    expect(there.status).toBe(400);
    expect(await saved('/Config/memory/absent.md')).toEqual(there);
    expect((await saved('/Config/apps/a/index.html')).status).toBe(400);
    expect([fx.headOf(w), fx.fileAtHead(w, 'memory/notes.md')]).toEqual([head, CONTENT['memory/notes.md']]);
  });

  test('without the rule "Configure other agents", a push, a Files save, move and delete of another agent\'s file are held for a person (202 agent_boundary), never saved; the owner still saves', async () => {
    const w = await workspace(true);
    const files = await filesOf(w);
    const { bearer } = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const rows = await db.select({ id: connectors.connectorId }).from(connectors).where(eq(connectors.projectId, w.projectId));
    for (const { id } of rows) await db.delete(connectorPolicies).where(eq(connectorPolicies.connectorId, id));
    const head = fx.headOf(w);
    const edited = agentFile('b').replace('Synthetic.', 'Edited.');
    const reasonOf = (r: { status: number; body: Record<string, unknown> }) => [r.status, r.body.held, (r.body.reason as { code?: string } | undefined)?.code];
    const pushed = await push(w, bearer.token, 'agents/b.yaml', edited);
    expect(reasonOf(pushed), JSON.stringify(pushed.body)).toEqual([202, true, 'agent_boundary']);
    const saved = await files(bearer.token, 'PUT', at('/Config/agents/b.yaml'), edited);
    expect(reasonOf(saved), JSON.stringify(saved.body)).toEqual([202, true, 'agent_boundary']);
    const removed = await files(bearer.token, 'DELETE', `files?path=${encodeURIComponent('/Config/agents/b.yaml')}`);
    // Removing an agent file takes manage there too: the level's reason is the one the held change names.
    expect(reasonOf(removed), JSON.stringify(removed.body)).toEqual([202, true, 'config_level_insufficient']);
    const moved = await files(bearer.token, 'POST', 'files/move', undefined, { from: '/Config/agents/b.yaml', to: '/Config/agents/c.yaml' });
    expect([moved.status, moved.body.code], JSON.stringify(moved.body)).not.toEqual([403, 'agent_boundary']);
    expect(moved.status).not.toBe(200);
    expect(fx.headOf(w)).toBe(head);
    expect((await files(w.token, 'PUT', at('/Config/agents/b.yaml'), edited)).status).toBe(200);
  });

  // AD12: the agent's view plus its person's own folder. The admin rule of Files is the person's, not the agent's.
  test('a Files folder nobody shared with the agent is closed to the session an owner started (404), and follows a share: read reads, write writes; My Kortix keeps its person\'s reach', async () => {
    const w = await workspace(true);
    const files = await filesOf(w);
    const agent = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const mine = await fx.myKortixSession(w, w.owner);
    expect((await files(w.token, 'PUT', at('/Team/a.md'), 'synthetic')).status).toBe(200);
    const asked = async (token: string) => ({
      folder: (await files(token, 'GET', `files?path=${encodeURIComponent('/Team')}`)).status,
      read: (await files(token, 'GET', at('/Team/a.md'))).status,
      write: (await files(token, 'PUT', at('/Team/b.md'), 'synthetic')).status,
      remove: (await files(token, 'DELETE', `files?path=${encodeURIComponent('/Team/b.md')}`)).status,
    });
    expect(await asked(agent.bearer.token)).toEqual({ folder: 404, read: 404, write: 404, remove: 404 });
    expect(await asked(mine.bearer.token)).toMatchObject({ folder: 200, read: 200, write: 200 });
    await shareWithWorker(w, '/Team', 'read');
    expect(await asked(agent.bearer.token)).toEqual({ folder: 200, read: 200, write: 403, remove: 403 });
    await shareWithWorker(w, '/Team', 'write');
    expect(await asked(agent.bearer.token)).toMatchObject({ folder: 200, read: 200, write: 200 });
  });

  test('flag off: the owner\'s own private session keeps the owner\'s reach in Files, as today', async () => {
    const w = await workspace(false);
    const files = await filesOf(w);
    const agent = await fx.agentSession(w, w.owner, LIST, 'worker');
    expect((await files(w.token, 'PUT', at('/Team/a.md'), 'synthetic')).status).toBe(200);
    expect((await files(agent.bearer.token, 'GET', at('/Team/a.md'))).status).toBe(200);
    expect((await files(agent.bearer.token, 'PUT', at('/Team/b.md'), 'synthetic')).status).toBe(200);
  });

  test('a config file at the volume head reads at its level: /Config/agents/b.yaml and /Config/skills 200, /Config 404', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const status = async (path: string) => (await get(w, s.bearer.token, `files/content?path=${encodeURIComponent(path)}`)).status;
    expect({ b: await status('agents/b.yaml'), skill: await status('skills/triage/SKILL.md'), daily: await status('workflows/daily.md') }).toEqual({ b: 200, skill: 200, daily: 404 });
    // The rest of the files at none: the worker's own file, the root manifest (in /Config).
    expect({ worker: await status('agents/worker.yaml'), root: await status('kortix.yaml') }).toEqual({ worker: 404, root: 404 });
    // files/raw reads as files/content.
    expect({ b: (await get(w, s.bearer.token, 'files/raw?path=agents%2Fb.yaml')).status, daily: (await get(w, s.bearer.token, 'files/raw?path=workflows%2Fdaily.md')).status }).toEqual({ b: 200, daily: 404 });
  });

  test('a config folder at the volume head lists and archives at its level: a path at none is left out, an archive that holds one is refused', async () => {
    const w = await workspace(true);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const listed = async (folder: string) => ((await get(w, s.bearer.token, `files?path=${folder}`)).body as unknown as Array<{ path: string }>).map((e) => e.path);
    expect({ skills: await listed('skills'), agents: await listed('agents'), workflows: await listed('workflows') }).toEqual({
      skills: ['skills/triage/SKILL.md'],
      agents: ['agents/b.yaml'],
      workflows: [],
    });
    const archive = async (folder: string) => (await get(w, s.bearer.token, `files/archive?path=${folder}`)).status;
    expect({ skills: await archive('skills'), agents: await archive('agents'), workflows: await archive('workflows') }).toEqual({ skills: 200, agents: 403, workflows: 403 });
  });

  test('config versions (kortix config pull) read at the level: files and changed paths at none are left out', async () => {
    const w = await workspace(true);
    // The owner changes a file at none for the session, then one it reads.
    expect((await push(w, w.token, 'workflows/daily.md', '# Owner edit\n')).status).toBe(200);
    expect((await push(w, w.token, 'skills/triage/SKILL.md', '---\nname: triage\ndescription: owner edit\n---\n')).status).toBe(200);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const list = await get(w, s.bearer.token, 'config/versions?limit=5');
    expect(list.status).toBe(200);
    const versions = (list.body as { versions: Array<{ id: string; paths: string[] }> }).versions;
    expect(versions.map((v) => v.paths)).toEqual([['skills/triage/SKILL.md'], [], []]);
    const detail = await get(w, s.bearer.token, `config/versions/${versions[1]!.id}`);
    const body = detail.body as { files: Array<{ path: string }>; diff: Array<{ path: string }> };
    expect([detail.status, body.files.map((f) => f.path), body.diff.map((d) => d.path)]).toEqual([200, ['agents/b.yaml', 'skills/triage/SKILL.md'], []]);
  });

  // More read grants: on every top folder no agent scope applies; on /Config the scope hides /Config/agents/worker.yaml alone;
  // with none the scope hides /Config too. Workspace content stays hidden in all three.
  test.each([[['/Config/agents', '/Config']], [['/Config']], [[]]])('a version that touches workspace content and /Config/agents/b.yaml: the session (read grants %p) sees b.yaml alone in the list and the detail; the owner sees all three', async (reads) => {
    const w = await workspace(true, { reads });
    const mixed = await landed(w, MIXED);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const pathsOf = async (token: string) => {
      const list = await get(w, token, 'config/versions?limit=5');
      return [list.status, (list.body as { versions: Array<{ id: string; paths: string[] }> }).versions.find((v) => v.id === mixed)?.paths];
    };
    expect(await pathsOf(s.bearer.token)).toEqual([200, ['agents/b.yaml']]);
    expect(await pathsOf(w.token)).toEqual([200, ['agents/b.yaml', 'apps/a/index.html', 'memory/x.md']]);

    const detail = await get(w, s.bearer.token, `config/versions/${mixed}`);
    const body = detail.body as { version: { paths: string[] }; files: Array<{ path: string }>; diff: Array<{ path: string }> };
    expect([detail.status, body.version.paths, body.diff.map((d) => d.path)]).toEqual([200, ['agents/b.yaml'], ['agents/b.yaml']]);
    // No content file of the version is named or hashed: the new ones, or `memory/notes.md` it already held.
    expect(body.files.map((f) => f.path).filter(isContent)).toEqual([]);
    // A config file the session reads is still listed.
    expect(body.files.map((f) => f.path)).toContain(reads.includes('/Config') ? 'workflows/daily.md' : 'agents/b.yaml');
    const text = JSON.stringify(detail.body);
    expect([text.includes('memory/'), text.includes('apps/a'), text.includes('synthetic app'), text.includes('Synthetic memory')]).toEqual([false, false, false, false]);
    // The owner's detail is unchanged: the content files are listed and diffed.
    const owner = (await get(w, w.token, `config/versions/${mixed}`)).body as { diff: Array<{ path: string }> };
    expect(owner.diff.map((d) => d.path).sort()).toEqual(['agents/b.yaml', 'apps/a/index.html', 'memory/x.md']);
  });

  test('a revert that would touch workspace content is refused with no name (404 config_file_not_found, as a hidden path); a restore or a write never touches content; the owner revert is refused as before', async () => {
    const w = await workspace(true, { reads: ['/Config/agents', '/Config'] });
    const parent = fx.headOf(w);
    const mixed = await landed(w, MIXED);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const revert = await call({ ...w, token: s.bearer.token }, 'POST', `/v1/projects/${w.projectId}/config/versions/${mixed}/revert`, {});
    expect([revert.status, revert.body.code]).toEqual([404, 'config_file_not_found']);
    expect(JSON.stringify(revert.body).includes('memory/') || JSON.stringify(revert.body).includes('apps/a')).toBe(false);
    expect(fx.headOf(w)).toBe(mixed);
    // A restore that names a content path: 400, naming only the path the session sent. A content write: 404, as a
    // path at none. The owner's revert of the version: 400 as before (content is never config), naming the paths.
    const named = await call({ ...w, token: s.bearer.token }, 'POST', `/v1/projects/${w.projectId}/config/restore`, { version: parent, paths: ['memory/x.md'] });
    expect([named.status, named.body.code, named.body.paths]).toEqual([400, 'config_path_invalid', ['memory/x.md']]);
    const written = await push(w, s.bearer.token, 'memory/x.md', '# Overwritten\n');
    expect([written.status, written.body.code]).toEqual([404, 'config_file_not_found']);
    const owner = await call(w, 'POST', `/v1/projects/${w.projectId}/config/versions/${mixed}/revert`, {});
    expect([owner.status, owner.body.code, owner.body.paths]).toEqual([400, 'config_path_invalid', ['apps/a/index.html', 'memory/x.md']]);
    expect(fx.headOf(w)).toBe(mixed);

    const restore = await call({ ...w, token: s.bearer.token }, 'POST', `/v1/projects/${w.projectId}/config/restore`, { version: parent, message: 'synthetic: restore' });
    expect([restore.status, restore.body.status]).toEqual([200, 'applied']);
    expect(JSON.stringify(restore.body).includes('memory/') || JSON.stringify(restore.body).includes('apps/a')).toBe(false);
    // b.yaml is back; the content the version added stays: a restore never writes workspace content.
    expect([fx.fileAtHead(w, 'agents/b.yaml'), fx.fileAtHead(w, 'memory/x.md'), fx.fileAtHead(w, 'apps/a/index.html')]).toEqual([
      agentFile('b'),
      MIXED['memory/x.md'],
      MIXED['apps/a/index.html'],
    ]);
  });

  test('git, workspace content, the whole tree and older versions: 403 session_repository_access_denied, reason git_needs_manage', async () => {
    const w = await workspace(true);
    const initial = fx.headOf(w);
    expect((await push(w, w.token, 'agents/b.yaml', agentFile('b').replace('Synthetic.', 'Owner edit.'))).status).toBe(200);
    const s = await fx.agentSession(w, w.owner, LIST, 'worker', VIEW_SESSION);
    const reads = [
      'files/content?path=memory%2Fnotes.md',
      'files/raw?path=memory%2Fnotes.md',
      'files/content?path=apps%2Fa%2Findex.html',
      'files?path=memory',
      'files?path=apps%2Fa',
      'files/archive?path=memory',
      'files?path=',
      'files/archive?path=',
      // A search at the head answers at the session's level (A4.6, integration-view-session-held-reads-http); at an older version it is git.
      `files/search?q=daily&ref=${initial}`,
      'files/history?path=agents%2Fb.yaml',
      `files/content?path=agents%2Fb.yaml&ref=${initial}`,
      'branches',
      'commits',
    ];
    const answers: Record<string, unknown> = {};
    for (const path of reads) answers[path] = await refusal(w, s.bearer.token, path);
    expect(answers).toEqual(Object.fromEntries(reads.map((path) => [path, GIT_NEEDS_MANAGE])));
  });

  test('flag off: a session without repository access is refused the config API, as today', async () => {
    const w = await workspace(false);
    // Its agent's list has no `project.gitops.read`: no repository access.
    const s = await fx.agentSession(w, w.owner, NO_GIT, 'worker', { repository_access: false });
    const answer = await push(w, s.bearer.token, 'agents/b.yaml', agentFile('b'));
    expect([answer.status, answer.body.code]).toEqual([403, 'session_repository_access_denied']);
    expect(answer.body.reason).toBeUndefined();
  });
});
