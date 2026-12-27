/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): `/Agents` is the Drive's alone, and the
 * agent definitions are in `/Config/agents` (Drive-style Access Plan,
 * decision AD81, which supersedes AD36).
 *
 * With `path_access` on, Files shows the config at `/Config` path for path:
 * `/Config/agents/<name>.yaml` is an agent's definition, in the config volume
 * (the config tree, projects/config-tree.ts), at the caller's config level.
 * `/Agents/<agent>/` is its Bot's folder on the Drive
 * (drives/agent-folder.ts), under the Drive's rules (`agentFolderGrants`,
 * admins, folder grants). `/Agents` itself is a plain Drive folder: any file
 * or folder may stand there, and nothing in it is config. Only a top-level
 * name a person could take for `/Config` is reserved; the switch of
 * `path_access` to on refuses it. With `path_access` off, nothing changes.
 *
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
const { accountMembers, connectorProjectPolicies, drives, iamRoleActions, iamRoles, platformUserRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive, getDrive, removeFolderGrant, setFolderGrant } = await import('../drives/service');
const { bustVolumeListCache } = await import('../drives/volumes');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('agents-drive-folder');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-agents-drive-' });
const OPERATOR = crypto.randomUUID();
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agents-drive-folder');
  fake.install();
  // As Platinum: a listing names the folders too. A Drive write lands on the Drive's head.
  fake.pagesListings = true;
  fake.storesDriveWrites = true;
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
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

const agentFile = (name: string, description: string, extra = '') =>
  `agents:\n  ${name}:\n    description: ${description}\n${extra}    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');

/** A split config: the root imports `agents/`; `alpha` is a primary agent (a Bot), `worker` the default agent. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/alpha.yaml': agentFile('alpha', 'A synthetic Bot.', '    primary: true\n'),
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.'),
};

const NOTES = 'Notes of the alpha Bot.\n';

/** A workspace with `CONFIG` on git and its volume, `config_volume` on, `path_access` and `kortix_v2_ux` as given. */
async function agentsWorkspace(flags: { pathAccess: boolean; kortixBot: boolean }) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, path_access: flags.pathAccess, kortix_v2_ux: flags.kortixBot } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

/** The project's drive, its volume in the fake holding `files` (path → content, no leading `/`) at its head (`''`), and older `versions`. */
async function driveOf(w: Workspace, files: Record<string, string>, versions: Record<string, Record<string, string>> = {}) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  const older = Object.entries(versions).map(([id, at]) => [id, new Map<string, string | Uint8Array>(Object.entries(at))] as const);
  fake.volumes.set(volume, new Map([...older, ['', new Map<string, string | Uint8Array>(Object.entries(files))]]));
  bustVolumeListCache(volume);
  return { driveId: drive.driveId, volume };
}

/** The Drive's files at its head: path → text. */
function driveFiles(volume: string): Record<string, string> {
  const head = fake.volumes.get(volume)!.get('')!;
  return Object.fromEntries([...head].map(([path, body]) => [path, typeof body === 'string' ? body : new TextDecoder().decode(body)]).sort(([a], [b]) => (a! < b! ? -1 : 1)));
}

/** A new account member of `w` with no project role (a member), or a custom project role of `actions`, and their bearer. */
async function member(w: Workspace, actions?: string[]): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`agents-merge-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (actions) {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `agents-merge-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-agents-member' })).secretKey };
}

/** A member who may run `agent` (an IAM object grant, as the agent share dialog writes it). */
async function runnerOf(w: Workspace, agent: string) {
  const m = await member(w);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: m.userId, grantedBy: w.owner });
  clearAuthorizeCaches();
  return m;
}

/** Store a config grant of `level` on tree path `path` for a person, as a share does. */
async function storeConfigGrant(w: Workspace, path: string, userId: string, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'user', ${userId}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

/** One Files request: status, headers and the body (JSON, else text). */
async function files(token: string, method: string, path: string, init: { body?: string; json?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...init.headers };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.body !== undefined) {
    body = init.body;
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
type Entry = { path: string; type: string; access: string };
const entriesOf = (r: { json: Record<string, unknown> }) => ((r.json.entries ?? []) as Entry[]).map((e) => ({ path: e.path, type: e.type, access: e.access }));
const refusal = (r: { status: number; json: Record<string, unknown> }) => [r.status, r.json.code, r.json.folders];

async function storedOverrides(projectId: string) {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return (row?.metadata as { experimental?: Record<string, unknown> } | null)?.experimental;
}

async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
  const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature, enabled }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('path_access and kortix_v2_ux on: /Agents is the Drive\'s, the definitions are in /Config/agents (AD81)', () => {
  test('the owner: the root lists /Agents from the Drive and /Config from the config; each lists and reads from its own store', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES, 'Agents/notes.txt': 'a Drive file\n', 'team/a.md': 'team notes\n' });

    const root = await files(w.token, 'GET', `${driveId}/files?path=/`);
    expect(root.status).toBe(200);
    expect(entriesOf(root).filter((e) => ['/Agents', '/Config', '/Skills'].includes(e.path))).toEqual([
      { path: '/Agents', type: 'dir', access: 'manage' },
      { path: '/Config', type: 'dir', access: 'manage' },
    ]);
    // /Agents: the Drive's entries, whatever their name; no definition.
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([
      { path: '/Agents/alpha', type: 'dir', access: 'manage' },
      { path: '/Agents/notes.txt', type: 'file', access: 'manage' },
    ]);
    // /Config/agents: the definitions, from the config volume.
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=${q('/Config/agents')}`))).toEqual([
      { path: '/Config/agents/alpha.yaml', type: 'file', access: 'manage' },
      { path: '/Config/agents/worker.yaml', type: 'file', access: 'manage' },
    ]);
    const definition = await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`);
    expect([definition.status, definition.text, definition.headers.get('etag')]).toEqual([200, CONFIG['agents/alpha.yaml'], `"${fx.headOf(w)}"`]);
    expect(await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).toMatchObject({ status: 200, text: NOTES });
    // A definition is never read through /Agents.
    expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`)).status).toBe(404);
  });

  test('a write goes to its own store: a definition saves a config version; anything in /Agents (a .yaml too) lands on the Drive', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });

    const before = fx.headOf(w);
    const edited = agentFile('alpha', 'Edited in Files.', '    primary: true\n');
    const save = await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`, { body: edited });
    expect(save.status).toBe(200);
    const head = fx.headOf(w);
    expect(head).not.toBe(before);
    expect(save.json).toMatchObject({ path: '/Config/agents/alpha.yaml', version: `"${head}"` });
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toBe(edited);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': NOTES });

    for (const [path, body] of [
      ['/Agents/alpha/notes.md', 'Rewritten notes.\n'],
      ['/Agents/alpha/plan.yaml', 'steps: []\n'],
      ['/Agents/alpha.yaml', 'a Drive file named as a definition\n'],
      ['/Agents/notes.txt', 'a Drive file\n'],
    ] as const) {
      const write = await files(w.token, 'PUT', `${driveId}/files/content?path=${q(path)}`, { body });
      expect([path, write.status, write.json.path]).toEqual([path, 200, path]);
    }
    expect((await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Agents/Archive' } })).status).toBe(200);
    expect(driveFiles(volume)).toEqual({
      'Agents/Archive/.keep': '',
      'Agents/alpha.yaml': 'a Drive file named as a definition\n',
      'Agents/alpha/notes.md': 'Rewritten notes.\n',
      'Agents/alpha/plan.yaml': 'steps: []\n',
      'Agents/notes.txt': 'a Drive file\n',
    });
    expect([fx.headOf(w), fx.fileAtHead(w, 'agents/alpha.yaml')]).toEqual([head, edited]);
  });

  test("a person who may run alpha reads the definition and the Bot folder at read; the Drive refuses their write, the config store holds it as a suggestion; a config grant opens the definition alone", async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const runner = await runnerOf(w, 'alpha');
    const outsider = await member(w);

    expect(entriesOf(await files(runner.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([{ path: '/Agents/alpha', type: 'dir', access: 'read' }]);
    expect(entriesOf(await files(runner.token, 'GET', `${driveId}/files?path=${q('/Config/agents')}`))).toEqual([{ path: '/Config/agents/alpha.yaml', type: 'file', access: 'read' }]);
    expect((await files(runner.token, 'GET', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`)).text).toBe(CONFIG['agents/alpha.yaml']!);
    expect((await files(runner.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).text).toBe(NOTES);
    const head = fx.headOf(w);
    const driveWrite = await files(runner.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`, { body: 'By a runner.\n' });
    expect(driveWrite.status).toBe(403);
    const configWrite = await files(runner.token, 'PUT', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`, { body: agentFile('alpha', 'By a runner.') });
    expect([configWrite.status, configWrite.json.status, configWrite.json.held]).toEqual([202, 'held', true]);
    expect([fx.headOf(w), driveFiles(volume)]).toEqual([head, { 'Agents/alpha/notes.md': NOTES }]);
    // AD83, `shared_drives` on and off: a workspace rule that blocks alpha's Files read passes its Bot folder on to no one.
    for (const sharedDrives of [true, false]) {
      await db
        .update(projects)
        .set({ metadata: { experimental: { config_volume: true, path_access: true, kortix_v2_ux: true, shared_drives: sharedDrives } } })
        .where(eq(projects.projectId, w.projectId));
      const [rule] = await db.insert(connectorProjectPolicies).values({ projectId: w.projectId, match: 'kortix.drives.files.content.get', action: 'block', position: 0 }).returning();
      try {
        expect([sharedDrives, (await files(runner.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).status]).toEqual([sharedDrives, 404]);
      } finally {
        await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.policyId, rule!.policyId));
      }
      expect([sharedDrives, (await files(runner.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).text]).toEqual([sharedDrives, NOTES]);
    }

    // A member who may not run alpha sees neither.
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`)).status).toBe(404);
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).status).toBe(404);
    // A config grant on the definition opens the definition, and only it.
    await storeConfigGrant(w, '/Config/agents/alpha.yaml', outsider.userId, 'read');
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`)).status).toBe(200);
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).status).toBe(404);
    expect((await files(outsider.token, 'GET', `${driveId}/files?path=${q('/Agents/alpha')}`)).status).toBe(404);
  });

  for (const pathAccess of [true, false]) {
    test(`a person who may edit agents reaches the Bot folder of an agent granted to them, never one hidden from them (path_access ${pathAccess ? 'on' : 'off'})`, async () => {
      const w = await agentsWorkspace({ pathAccess, kortixBot: true });
      const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
      const editor = await member(w, ['project.read', 'project.session.start', 'project.file.read', 'project.agent.write']);
      const path = q('/Agents/alpha/notes.md');
      expect((await files(editor.token, 'GET', `${driveId}/files/content?path=${path}`)).status).toBe(404);
      expect(entriesOf(await files(editor.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([]);
      expect([403, 404]).toContain((await files(editor.token, 'PUT', `${driveId}/files/content?path=${path}`, { body: 'Taken over.\n' })).status);
      expect([403, 404]).toContain((await files(editor.token, 'DELETE', `${driveId}/files?path=${path}`)).status);
      expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': NOTES });
      // The owner keeps every folder.
      expect((await files(w.token, 'GET', `${driveId}/files/content?path=${path}`)).text).toBe(NOTES);
      // Shared with them, the right to edit agents gives write, as before.
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'alpha', principalType: 'member', principalId: editor.userId, grantedBy: w.owner });
      clearAuthorizeCaches();
      expect((await files(editor.token, 'PUT', `${driveId}/files/content?path=${path}`, { body: 'By an editor.\n' })).status).toBe(200);
      expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': 'By an editor.\n' });
    });
  }

  test("an agent session of alpha: its own Bot folder at write (the Drive's rule); seeded with no config grant, it sees no /Config", async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const launcher = await runnerOf(w, 'alpha');
    const session = await fx.agentSession(w, launcher.userId, ['project.file.read', 'project.gitops.read'], 'alpha');
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, path_access: true, kortix_v2_ux: true }, path_access_seed: { version: 'synthetic', at: new Date(0).toISOString() } } })
      .where(eq(projects.projectId, w.projectId));
    const token = session.bearer.token;

    const root = await files(token, 'GET', `${driveId}/files?path=/`);
    expect(entriesOf(root).some((e) => e.path === '/Config')).toBe(false);
    const own = (await files(token, 'GET', `${driveId}/access?path=${q('/Agents/alpha')}`)).json.access as string;
    expect(['write', 'manage']).toContain(own);
    expect(entriesOf(await files(token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([{ path: '/Agents/alpha', type: 'dir', access: own }]);
    expect((await files(token, 'GET', `${driveId}/files/content?path=${q('/Config/agents/alpha.yaml')}`)).status).toBe(404);
    expect((await files(token, 'PUT', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`, { body: 'By the Bot.\n' })).status).toBe(200);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': 'By the Bot.\n' });
  });

  test('only a name a person could take for /Config is reserved: /Agents, /Skills and /agents are Drive folders; a restore holding /Config answers 409', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'team/a.md': 'team notes\n' }, { vd_config: { 'config/x.md': 'a lookalike\n' }, vd_agents: { 'Agents/notes.txt': 'a Drive file\n' } });
    expect([
      refusal(await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/config' } })),
      refusal(await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/CONFIG/x.md')}`, { body: 'x' })),
      refusal(await files(w.token, 'POST', `${driveId}/files/move`, { json: { from: '/team', to: '/Config ' } })),
    ]).toEqual([
      [409, 'files_reserved_name_taken', ['/config']],
      [409, 'files_reserved_name_taken', ['/CONFIG']],
      // The name as the Drive stores it: whitespace at either end trimmed.
      [409, 'files_reserved_name_taken', ['/Config']],
    ]);
    for (const path of ['/Skills', '/agents', '/Agents/Archive']) {
      expect([path, (await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path } })).status]).toEqual([path, 200]);
    }
    expect(Object.keys(driveFiles(volume))).toEqual(['Agents/Archive/.keep', 'Skills/.keep', 'agents/.keep', 'team/a.md']);
    const restore = (versionId: string) => files(w.token, 'POST', `${driveId}/restore`, { json: { versionId } });
    expect(refusal(await restore('vd_config'))).toEqual([409, 'files_reserved_name_taken', ['/config']]);
    // Past the reserved names: the fake has no restore route, so storage's own answer comes back.
    expect((await restore('vd_agents')).json.code).not.toBe('files_reserved_name_taken');
  });

  test('nothing moves between the config and the Drive, either way: 409 files_move_crosses_config', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const head = fx.headOf(w);
    for (const [from, to] of [
      ['/Config/agents/alpha.yaml', '/Agents/alpha/alpha.yaml'],
      ['/Agents/alpha/notes.md', '/Config/agents/notes.yaml'],
      ['/Agents/alpha', '/Config/alpha'],
    ] as const) {
      expect([from, to, ...refusal(await files(w.token, 'POST', `${driveId}/files/move`, { json: { from, to } }))]).toEqual([from, to, 409, 'files_move_crosses_config', undefined]);
    }
    expect([fx.headOf(w), driveFiles(volume)]).toEqual([head, { 'Agents/alpha/notes.md': NOTES }]);
  });

  test('sharing: /Config/agents/alpha.yaml takes a config grant, /Agents/alpha and /Agents a Drive folder grant (a person or an agent)', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const runner = await runnerOf(w, 'alpha');
    const access = async (path: string) => (await files(w.token, 'GET', `${driveId}/access?path=${q(path)}`)).json;

    // The config view names the role rule (`generalAccess`); the Drive view does not.
    expect(await access('/Config/agents/alpha.yaml')).toMatchObject({ path: '/Config/agents/alpha.yaml', grants: [], generalAccess: { action: 'project.agent.write' } });
    for (const path of ['/Agents', '/Agents/alpha']) {
      const drive = await access(path);
      expect([path, drive.path, drive.access, 'generalAccess' in drive]).toEqual([path, path, 'manage', false]);
    }

    expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha', principalType: 'user', principalId: runner.userId, level: 'read' } })).status).toBe(200);
    expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Config/agents/alpha.yaml', principalType: 'user', principalId: runner.userId, level: 'write' } })).status).toBe(200);
    expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha', principalType: 'agent', principalId: 'worker', level: 'read' } })).status).toBe(200);

    const rows = (await db.execute(sql`
      select object_type, object_id, principal_type from kortix.role_assignments
       where scope_type = 'project' and scope_id = ${w.projectId} and object_type in ('config', 'folder') and object_id like '%alpha%'
       order by object_type, principal_type`)) as unknown as Array<{ object_type: string; object_id: string; principal_type: string }>;
    expect(rows.map((r) => [r.object_type, r.principal_type, r.object_id.endsWith('/Config/agents/alpha.yaml') || r.object_id === '/Config/agents/alpha.yaml', r.object_id.endsWith('/Agents/alpha')])).toEqual([
      ['config', 'user', true, false],
      // An agent's grant names its service account.
      ['folder', 'service_account', false, true],
      ['folder', 'user', false, true],
    ]);
  });
});

describe('the switch of path_access to on (AD30, AD81)', () => {
  for (const kortixBot of [true, false]) {
    test(`kortix_v2_ux ${kortixBot ? 'on' : 'off'}: a Drive /Agents and /Skills of any content, shared or not, is accepted`, async () => {
      const w = await agentsWorkspace({ pathAccess: false, kortixBot });
      const { driveId } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES, 'Agents/notes.txt': 'a Drive file\n', 'Agents/Archive/x.md': 'old\n', 'Skills/x.md': 'a Drive file\n', 'team/a.md': 'team notes\n' });
      const agent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
      await setFolderGrant({ drive: (await getDrive(driveId))!, path: '/Agents', principal: { type: 'agent', id: agent }, level: 'read', grantedBy: w.owner });
      expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
      expect(await storedOverrides(w.projectId)).toMatchObject({ path_access: true, kortix_v2_ux: kortixBot });
    });
  }

  test('a Drive /Config, a lookalike, or a Drive share at either → 409 naming each; the flag stays off', async () => {
    const w = await agentsWorkspace({ pathAccess: false, kortixBot: true });
    const { volume, driveId } = await driveOf(w, { 'Config/x.md': 'a Drive file\n', 'c\u043enfig/y.md': 'a lookalike\n', 'Agents/alpha/notes.md': NOTES });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 409, body: { code: 'files_reserved_name_taken', folders: ['/Config', '/c\u043enfig'] } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: false, kortix_v2_ux: true });

    // The files gone, a share of /config would still name a reserved path: refused.
    fake.volumes.get(volume)!.set('', new Map([['Agents/alpha/notes.md', NOTES]]));
    bustVolumeListCache(volume);
    const agent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    const drive = (await getDrive(driveId))!;
    const grantId = await setFolderGrant({ drive, path: '/config', principal: { type: 'agent', id: agent }, level: 'read', grantedBy: w.owner });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 409, body: { code: 'files_reserved_name_taken', folders: ['/config'] } });
    await removeFolderGrant(drive, grantId);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
  });
});

describe("path_access off: /Agents is the Drive's, as before, with kortix_v2_ux on and off", () => {
  for (const kortixBot of [true, false]) {
    test(`kortix_v2_ux ${kortixBot ? 'on' : 'off'}: every path in /Agents lists, reads, writes and shares on the Drive`, async () => {
      const w = await agentsWorkspace({ pathAccess: false, kortixBot });
      const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES, 'Agents/notes.txt': 'a Drive file\n', 'team/a.md': 'team notes\n' });
      const runner = await runnerOf(w, 'alpha');
      expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([
        { path: '/Agents/alpha', type: 'dir', access: 'manage' },
        { path: '/Agents/notes.txt', type: 'file', access: 'manage' },
      ]);
      // A runner reaches the Bot folder only through kortix_v2_ux.
      const asRunner = await files(runner.token, 'GET', `${driveId}/files?path=/Agents`);
      expect([asRunner.status, entriesOf(asRunner)]).toEqual(kortixBot ? [200, [{ path: '/Agents/alpha', type: 'dir', access: 'read' }]] : [404, []]);
      expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).text).toBe(NOTES);
      const head = fx.headOf(w);
      for (const path of ['/Agents/alpha.yaml', '/Agents/more.txt', '/Agents/alpha/more.md']) {
        expect([path, (await files(w.token, 'PUT', `${driveId}/files/content?path=${q(path)}`, { body: 'x' })).status]).toEqual([path, 200]);
      }
      expect((await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Agents/Archive' } })).status).toBe(200);
      expect(fx.headOf(w)).toBe(head);
      expect(Object.keys(driveFiles(volume))).toEqual(['Agents/Archive/.keep', 'Agents/alpha.yaml', 'Agents/alpha/more.md', 'Agents/alpha/notes.md', 'Agents/more.txt', 'Agents/notes.txt', 'team/a.md']);
      const bot = (await files(w.token, 'GET', `${driveId}/access?path=${q('/Agents/alpha')}`)).json;
      expect([bot.path, 'generalAccess' in bot]).toEqual(['/Agents/alpha', false]);
      expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha', principalType: 'agent', principalId: 'worker', level: 'read' } })).status).toBe(200);
    });
  }
});
