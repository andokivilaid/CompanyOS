/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the Files tree with the flag
 * `config_one_tree` (One Tree Plan P1). `/Config` shows the whole
 * repository on the config volume, app source and scripts included, and
 * every file takes its level like any config path: Google Drive style, per
 * file or folder. A person with no file read reads exactly the tree file
 * shared with them. `memory/` stays out. Off, `/Config` shows config only.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { browserSession } = await import('./helpers/browser-session');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, drives, iamRoleActions, iamRoles, platformUserRoles, projectSessions, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { bustVolumeListCache } = await import('../drives/volumes');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('files-one-tree');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-files-one-tree-' });
const OPERATOR = crypto.randomUUID();
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-files-one-tree');
  fake.install();
  // As Platinum: a listing names the folders too (the Files root lists the Drive's top folders).
  fake.pagesListings = true;
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
  // The config object type, as the migration that lets a share write config grants will add it. This suite's database is its own.
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
});
afterAll(async () => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await operator?.dispose();
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const FILE_WRITE = 'project.file.write';
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];
/** A session's metadata as session create stores it before the seed, with its agent's repository grant. */
const BEFORE_SEED = { repository_access: true };
/** A session's metadata in view mode (M1), as the refresh after the seed stores it: no repository, the view marker. */
const VIEW_SESSION = { repository_access: false, repository_access_view: true };
/** Store {@link VIEW_SESSION} on session `sessionId`: what its next refresh stores once the workspace is seeded. */
const enterViewMode = (sessionId: string) => db.update(projectSessions).set({ metadata: VIEW_SESSION }).where(eq(projectSessions.sessionId, sessionId));

const agentFile = (name: string, description: string) =>
  `agents:\n  ${name}:\n    description: ${description}\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');
const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';
const DAILY = '# daily\n\nA synthetic workflow.\n';

/** A split config: the root imports `agents/`, one agent file, one skill, one workflow. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.').replace('kortix_permissions: []', `kortix_permissions: [project.agent.write, ${FILE_WRITE}]`),
  'skills/triage/SKILL.md': SKILL_MD,
  'workflows/daily.md': DAILY,
};

/** A workspace with `CONFIG` on git and its volume, `config_volume` on, `path_access` as given, automerge off (an agent's change is held). */
async function treeWorkspace(pathAccess: boolean, files: Record<string, string> = CONFIG) {
  const w = await fx.workspace('on', { main: files, volume: files });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, path_access: pathAccess } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

/** The project's drive, its volume in the fake holding `files` (path → content, no leading `/`) at one version. */
async function driveOf(w: Workspace, files: Record<string, string>) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  // The Drive reads its head with no `at`: the fake keys that version as ''.
  fake.volumes.set(volume, new Map([['', new Map(Object.entries(files))]]));
  return { driveId: drive.driveId, volume };
}

/** A new account member of `w` with no project role (a member), or a custom project role of `actions`, and their bearer. */
async function member(w: Workspace, actions?: string[]): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`files-tree-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (actions) {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `files-tree-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-files-member' })).secretKey };
}

/** Store a config grant of `level` on tree path `path` for a person, as a share will. */
async function storeConfigGrant(w: Workspace, path: string, userId: string, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'user', ${userId}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

/** One Files request: status, headers and the body (JSON, else text). */
async function files(token: string, method: string, path: string, init: { body?: string | Uint8Array; json?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...init.headers };
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.body !== undefined) {
    body = init.body as BodyInit;
  }
  const res = await app.request(`/v1/drives/${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json: json ?? {} };
}

const q = encodeURIComponent;
type Entry = { path: string; name: string; type: string; size: number; access: string };
const entriesOf = (r: { json: Record<string, unknown> }) => (r.json.entries as Entry[]).map((e) => ({ path: e.path, type: e.type, access: e.access }));
/** The config entries of the Files root: `/Config` alone (AD81); the old top names never show. */
const configTops = (r: { json: Record<string, unknown> }) => entriesOf(r).filter((e) => ['/Agents', '/Skills', '/Config'].includes(e.path));


const TREE: Record<string, string> = {
  ...CONFIG,
  'apps/site/index.ts': 'export const site = 1;\n',
  'apps/site/package.json': '{"name":"site"}\n',
  'scripts/sync.py': 'print("sync")\n',
  'README.md': '# Synthetic\n',
};

async function oneTreeWorkspace(on: boolean) {
  const w = await treeWorkspace(true, TREE);
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, path_access: true, ...(on ? { config_one_tree: true } : {}) } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

describe('config_one_tree on: the whole repository in /Config, Google Drive style', () => {
  test('the owner lists app source, scripts and root files under /Config, and reads a tree file\'s bytes', async () => {
    const w = await oneTreeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const top = entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Config`)).map((e) => e.path);
    expect(top).toEqual(expect.arrayContaining(['/Config/apps', '/Config/scripts', '/Config/README.md']));
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Config/apps/site`)).map((e) => e.path).sort()).toEqual(['/Config/apps/site/index.ts', '/Config/apps/site/package.json']);
    const read = await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Config/apps/site/index.ts')}`);
    expect([read.status, read.text]).toEqual([200, TREE['apps/site/index.ts']]);
  });

  test('the owner saves a tree file through Files: a new config version holds it', async () => {
    const w = await oneTreeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const saved = await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Config/scripts/sync.py')}`, { body: 'print("edited")\n' });
    expect(saved.status).toBe(200);
    const read = await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Config/scripts/sync.py')}`);
    expect(read.text).toBe('print("edited")\n');
  });

  test('a member with no file read reads exactly the one tree file shared with them; its sibling and other tree files answer 404', async () => {
    const w = await oneTreeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const m = await member(w);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/apps/site/index.ts')}`)).status).toBe(404);
    await storeConfigGrant(w, '/Config/apps/site/index.ts', m.userId, 'read');
    clearAuthorizeCaches();
    const read = await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/apps/site/index.ts')}`);
    expect([read.status, read.text]).toEqual([200, TREE['apps/site/index.ts']]);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/apps/site/package.json')}`)).status).toBe(404);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/scripts/sync.py')}`)).status).toBe(404);
  });
});

describe('config_one_tree off: /Config shows config only', () => {
  test('app source is not in /Config and its path answers 404 to the owner', async () => {
    const w = await oneTreeWorkspace(false);
    const { driveId } = await driveOf(w, {});
    const top = entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Config`)).map((e) => e.path);
    expect(top).not.toContain('/Config/apps');
    expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Config/apps/site/index.ts')}`)).status).toBe(404);
  });
});
