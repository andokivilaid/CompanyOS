/**
 * Fixtures of the suites that switch a workspace to one tree
 * (`config_one_tree`, projects/one-tree/): a workspace on its config volume
 * with Drive-style access on and seeded, a `/Project` on a shared Drive, and
 * people and agent sessions who read and write over HTTP. Every fixture is
 * synthetic. The world is GitHub sync's (`repo-sync.ts`).
 */
import { afterAll, beforeAll, spyOn } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { accountMembers, iamRoleActions, iamRoles, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { config } from '../../config';
import { markProjectFolderMade } from '../../drives/project-folder';
import { ensureProjectDrive, openVolumeFor } from '../../drives/service';
import { toggleEffectsSettled } from '../../feature-flags/toggle-effects';
import { writeProjectFeatureFlag } from '../../feature-flags/write';
import { clearAuthorizeCaches } from '../../iam/authorize';
import { bindAgentDefaultRolesFor } from '../../iam/agent-default-role';
import { app } from '../../index';
import { loadProjectRow } from '../../projects/lib/project-access';
import { seedPathAccess } from '../../projects/path-access-seed';
import { createAccountToken } from '../../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { db } from '../../shared/db';
import { insertIntoView } from './compat-views';
import { headOf, platinum, putFakeFile } from './config-import';
import { installRepoSyncSuite, syncedWorkspace, type SyncedWorkspace } from './repo-sync';

const agentFile = (name: string, permissions: string[]) =>
  `agents:\n  ${name}:\n    description: Synthetic.\n    tools: "*"\n    kortix_permissions: [${permissions.join(', ')}]\n    connectors: []\n    secrets: []\n`;
/** An agent that edits config on its own, one that reads files, and one that reads none. */
export const AGENTS: Record<string, string[]> = {
  writer: ['project.file.read', 'project.gitops.read', 'project.file.write', 'project.skill.write', 'project.config.automerge'],
  reader: ['project.file.read', 'project.gitops.read'],
  blind: ['project.read'],
};
export const CONFIG: Record<string, string> = {
  'kortix.yaml': 'default_agent: writer\nimports:\n  - agents/\n',
  'workflows/daily.md': '# Daily\n',
  ...Object.fromEntries(Object.entries(AGENTS).map(([name, list]) => [`agents/${name}.yaml`, agentFile(name, list)])),
};

export function installOneTreeSuite(label: string): void {
  installRepoSyncSuite(label);
  const saved = { volumes: config.KORTIX_CONFIG_VOLUMES, access: config.KORTIX_PATH_ACCESS };
  // The retries of a save wait seconds: no real sleep.
  let sleep: ReturnType<typeof spyOn>;
  beforeAll(() => {
    config.KORTIX_CONFIG_VOLUMES = '';
    config.KORTIX_PATH_ACCESS = '';
    sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
  });
  afterAll(async () => {
    await toggleEffectsSettled();
    config.KORTIX_CONFIG_VOLUMES = saved.volumes;
    config.KORTIX_PATH_ACCESS = saved.access;
    sleep.mockRestore();
  });
}

export interface OneTreeWorkspace extends SyncedWorkspace {
  driveId: string;
  volumeName: string;
}

/** A workspace whose config is `CONFIG` and whose `/Project` holds `folder` (path inside it → text). */
export async function folderWorkspace(folder: Record<string, string>, opts: { repo?: Record<string, string>; sync?: boolean; flags?: Record<string, boolean> } = {}): Promise<OneTreeWorkspace> {
  const ws = await syncedWorkspace({ ...CONFIG, ...opts.repo }, { enabled: opts.sync === true, flags: { path_access: true, change_request_automerge: true, ...opts.flags } });
  const drive = await ensureProjectDrive(ws.accountId, ws.projectId);
  await openVolumeFor(drive);
  // The fake answers no head for a shared volume nothing was written to.
  putFakeFile(drive.platinumVolumeName, '/Team/plan.md', Buffer.from('# Plan\n'));
  for (const [path, text] of Object.entries(folder)) putFakeFile(drive.platinumVolumeName, `/Project/${path}`, Buffer.from(text));
  await seedPathAccess((await loadProjectRow(ws.projectId))!);
  await bindAgentDefaultRolesFor(ws.projectId);
  if (!opts.sync) await markProjectFolderMade(ws.projectId, '1'.repeat(40));
  clearAuthorizeCaches();
  return { ...ws, driveId: drive.driveId, volumeName: drive.platinumVolumeName };
}

/** The operator's switch, and everything that runs behind its answer. */
export async function switchOn(ws: Pick<SyncedWorkspace, 'projectId'>, oneTree?: Parameters<typeof writeProjectFeatureFlag>[3] extends infer O ? (O extends { oneTree?: infer T } ? T : never) : never) {
  const row = await writeProjectFeatureFlag(ws.projectId, 'config_one_tree', true, { operatorChecked: true, ...(oneTree ? { oneTree } : {}) });
  await toggleEffectsSettled();
  clearAuthorizeCaches();
  return row;
}

/** Every file of the Drive, by path. */
export function driveFiles(ws: Pick<OneTreeWorkspace, 'volumeName'>, folder: string): Record<string, string> {
  const files = [...headOf(platinum.volumes.get(ws.volumeName)!).files].filter(([path]) => path.startsWith(`${folder}/`) && !path.endsWith('/.keep'));
  return Object.fromEntries(files.map(([path, f]) => [path, Buffer.from(f.bytes).toString('utf8')] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export const flagsOf = async (projectId: string) =>
  ((await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId)))[0]!.metadata as { experimental: Record<string, boolean> }).experimental;

export interface Caller {
  /** The user id, or the agent's service account id. */
  id: string;
  token: string;
}

/** A person: an account role, or a custom project role of `actions`. */
export async function person(ws: SyncedWorkspace, role: 'owner' | 'admin' | 'member' | 'manager' | string[]): Promise<Caller> {
  const id = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${id}::uuid, ${`one-tree-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId: id, accountId: ws.accountId, accountRole: role === 'owner' || role === 'admin' ? role : 'member', isSuperAdmin: false });
  if (role === 'manager') {
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${ws.accountId}, 'user', ${id}, role_id, 'project', ${ws.projectId} from kortix.roles where account_id is null and scope_type = 'project' and key = 'manager'`);
  }
  if (Array.isArray(role)) {
    const roleId = await customRole(ws, role);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${ws.accountId}, 'user', ${id}, ${roleId}, 'project', ${ws.projectId})`);
  }
  clearAuthorizeCaches();
  return { id, token: (await createAccountToken({ accountId: ws.accountId, userId: id, name: 'synthetic' })).secretKey };
}

async function customRole(ws: SyncedWorkspace, actions: string[]): Promise<string> {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: ws.accountId, key: `one-tree-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  return roleId;
}

/** A running session of `agent`, started by `launcher`. */
export async function session(ws: SyncedWorkspace, agent: string, launcher: string): Promise<Caller> {
  const sessionId = crypto.randomUUID();
  const ids = { accountId: ws.accountId, projectId: ws.projectId };
  await db.insert(projectSessions).values({ ...ids, sessionId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: agent, createdBy: launcher, metadata: { repository_access: false, repository_access_view: true } });
  await db.insert(sessionSandboxes).values({ ...ids, sandboxId: sessionId, sessionId, provider: 'platinum', status: 'provisioning' });
  const serviceAccountId = await ensureAgentServiceAccount({ ...ids, agentName: agent });
  const token = await createAccountToken({ ...ids, userId: launcher, sessionId, name: 'synthetic-session', agentGrant: { agent, permissions: AGENTS[agent]!, connectors: [], env: [], apps: [] }, serviceAccountId });
  return { id: serviceAccountId, token: token.secretKey };
}

export async function request(ws: Pick<OneTreeWorkspace, 'driveId'>, who: Caller, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  const res = await app.request(`/v1/drives/${ws.driveId}/files${path}`, { method, headers: { Authorization: `Bearer ${who.token}` }, ...(body !== undefined ? { body } : {}) });
  return { status: res.status, text: await res.text() };
}

/** The level `who` has on file `path`, as the Files listing of its folder says; `none` when it is not there for them. */
export async function levelOf(ws: Pick<OneTreeWorkspace, 'driveId'>, who: Caller, path: string): Promise<string> {
  const read = await request(ws, who, 'GET', `/content?path=${encodeURIComponent(path)}`);
  if (read.status !== 200) return 'none';
  const list = await request(ws, who, 'GET', `?path=${encodeURIComponent(path.slice(0, path.lastIndexOf('/')))}`);
  if (list.status !== 200) return 'read';
  return (JSON.parse(list.text) as { entries: Array<{ path: string; access: string }> }).entries.find((e) => e.path === path)?.access ?? 'read';
}
