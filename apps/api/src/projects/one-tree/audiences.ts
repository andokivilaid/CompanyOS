/**
 * What the switch to one tree reads about access (One Tree Plan P5): the
 * rows on the config volume, the rows in `/Project`, and what each audience
 * has on `/Project` by its project rights (decision AD98). `access.ts`
 * decides from them; {@link writeAccess} stores what it decided.
 *
 * A person's level follows from the audiences they are in: the workspace,
 * their roles, their teams and their own rows. IAM may give a person more
 * than those add up to (a right from two roles together), so each person is
 * asked too: more becomes a row of their own; less refuses the switch.
 */
import type { AgentGrant } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { type FolderGrant, pathWithinFolder } from '../../drives/folders';
import { PROJECT_FOLDER_DIR, workspaceFolderOf } from '../../drives/project-folder';
import { type DriveRow, listFolderGrants, listFolderListRows } from '../../drives/service';
import { actorForUser } from '../../iam/actor';
import { agentPrincipalMay, authorize, configAudienceOf } from '../../iam/authorize';
import { CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS } from '../../iam/assignments';
import { loadSystemRoles } from '../../iam/catalog';
import { accountMemberJoinRows, workspaceMembersAmong } from '../../iam/membership-read';
import { CONFIG_TREE, CONFIG_TREE_ROOT, configRestTrees, levelTreePath, listConfigRows, PROJECT_FOLDER_ACTIONS, projectFolderAudienceLevel, removeConfigGrant, setConfigGrant } from '../../iam/path-access';
import { accountCustomRoles, roleActionRows } from '../../iam/role-read';
import { activeAgentServiceAccountId, ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { grantsOfManifestText } from '../agents/grants';
import { configReaderAt } from '../config-source';
import type { ProjectRow } from '../lib/serializers';
import { type AccessInput, type AccessPlan, type TreeFile, type TreeLevel, type TreeRow } from './access';
import { destinationOf } from './paths';

const WORKSPACE = 'workspace';
const audienceKey = (grant: Pick<FolderGrant, 'principalType' | 'principalId'>) => `${grant.principalType}:${grant.principalId}`;
const generalKey = (row: { audience: string; roleId: string | null }) => (row.audience === 'workspace' ? WORKSPACE : `role:${row.roleId}`);

interface StoredRow extends TreeRow {
  grantId: string;
  source: string;
}

export interface StoredAccess {
  rows: StoredRow[];
  /** The rows stored in `/Project`, memory's aside. */
  shares: TreeRow[];
  /** The rows that reach workspace memory, by their path in `/Memory`. */
  memory: Array<TreeRow & { source: string }>;
}

export interface AccessWorld extends StoredAccess {
  root: string;
  base: Map<string, TreeLevel>;
  fixed: string[];
  /** Members IAM gives less on `/Project` than their roles do: their level would grow. */
  narrowed: number;
}

const RANK = { none: 0, list: 1, read: 2, write: 3, manage: 4 } as const;
const rank = (level: TreeLevel | null | undefined) => RANK[level ?? 'none'];

/** The stored rows, read now. */
export async function readRows(projectId: string, drive: DriveRow | null): Promise<StoredAccess> {
  const [stored, grants, lists] = await Promise.all([listConfigRows(projectId), drive ? listFolderGrants(drive, { people: true }) : [], drive ? listFolderListRows(drive) : []]);
  const inFolder = [
    ...grants.map((g) => ({ audience: audienceKey(g), path: g.path, level: g.level as TreeLevel, source: g.source ?? 'manual' })),
    ...lists.map((r) => ({ audience: WORKSPACE, path: r.path, level: 'list' as const, source: r.source })),
  ].filter((r) => pathWithinFolder(r.path, PROJECT_FOLDER_DIR));
  const memoryTop = workspaceFolderOf({ oneTree: true }).dir;
  return {
    rows: [
      ...stored.grants.map((g) => ({ audience: audienceKey(g), path: g.path, level: g.level, grantId: g.grantId!, source: g.source ?? 'manual' })),
      ...[...stored.general, ...stored.listed].map((r) => ({ audience: generalKey(r), path: r.path, level: r.level, grantId: r.grantId, source: r.source })),
    ],
    shares: inFolder.filter((r) => destinationOf(r.path)?.store === 'config'),
    memory: inFolder.flatMap((r) => {
      if (r.path === PROJECT_FOLDER_DIR) return [{ ...r, path: memoryTop }];
      const to = destinationOf(r.path);
      return to?.store === 'files' ? [{ ...r, path: to.path }] : [];
    }),
  };
}

/** Read it all. `agents`: every agent the config declares. `apply` false makes no service account. */
async function readAccess(project: ProjectRow, drive: DriveRow | null, agents: ReadonlyMap<string, AgentGrant>, topEntries: readonly string[], apply: boolean): Promise<AccessWorld> {
  const root = project.manifestPath ?? 'kortix.yaml';
  const stored = await readRows(project.projectId, drive);
  const base = await baseLevels(project, agents, apply);
  const narrowed = await addPeople(project, base);
  return { root, ...stored, base, fixed: [CONFIG_TREE.agents, CONFIG_TREE.skills, ...configRestTrees(root, topEntries)], narrowed };
}

/** {@link readAccess} with what config version `head` declares; `held`: the paths whose top folders the rest's fixed rows stand on. */
export async function readAccessAt(project: ProjectRow, drive: DriveRow | null, head: string, held: Iterable<string>, apply: boolean): Promise<AccessWorld> {
  const manifest = await (await configReaderAt(project, head, { gitAuth: 'none' })).readManifestFile({ strictRef: true });
  const top = [...new Set([...held].map((path) => path.split('/')[0]!))];
  return readAccess(project, drive, grantsOfManifestText(manifest?.content ?? null), top, apply);
}

/** {@link AccessWorld.narrowed} of the workspace now, whatever its config declares. */
export const narrowedMembers = async (project: ProjectRow): Promise<number> => addPeople(project, await baseLevels(project, new Map(), false));

/** The level of the workspace, of each role and of each agent. */
async function baseLevels(project: ProjectRow, agents: ReadonlyMap<string, AgentGrant>, apply: boolean): Promise<Map<string, TreeLevel>> {
  const { accountId, projectId } = project;
  const base = new Map<string, TreeLevel>();
  const add = (audience: string, level: TreeLevel | null) => {
    if (level) base.set(audience, level);
  };
  const [system, custom] = await Promise.all([loadSystemRoles(), accountCustomRoles(accountId)]);
  const member = system.byKey.get('project:member')?.actions ?? new Set<string>();
  add(WORKSPACE, projectFolderAudienceLevel('person', (action) => member.has(action)));
  for (const key of CONFIG_ROLE_AUDIENCE_SYSTEM_KEYS) {
    const role = system.byKey.get(`project:${key}`);
    if (role) add(`role:${role.roleId}`, projectFolderAudienceLevel('person', (action) => role.actions.has(action)));
  }
  for (const role of custom) {
    const actions = new Set((await roleActionRows(role.roleId)).map((row) => row.action));
    add(`role:${role.roleId}`, projectFolderAudienceLevel('person', (action) => actions.has(action)));
  }
  for (const [agentName, grant] of agents) {
    if (isMyKortixAgentName(agentName)) continue;
    const ids = { accountId, projectId, agentName };
    const serviceAccountId = apply ? await ensureAgentServiceAccount(ids) : await activeAgentServiceAccountId(ids);
    const may = await agentPrincipalMay({ accountId, projectId, serviceAccountId, grant });
    // An agent reads `/Project`, and writes only what is shared with it.
    add(`agent:${serviceAccountId ?? agentName}`, projectFolderAudienceLevel('agent', may));
  }
  return base;
}

/** Give each member IAM lets further than their roles a level of their own; count the members it stops earlier. */
async function addPeople(project: ProjectRow, base: Map<string, TreeLevel>): Promise<number> {
  const { accountId, projectId } = project;
  const members = (await accountMemberJoinRows(accountId)).map((row) => row.userId);
  const people = await workspaceMembersAmong(accountId, projectId, members);
  let narrowed = 0;
  await mapWithConcurrency(people, 8, async ({ user_id: userId }) => {
    const actor = actorForUser(userId, accountId);
    const audience = await configAudienceOf(actor, projectId);
    // An owner or an admin manages both; a person who does not reach the workspace has nothing on either.
    if (audience.ownerOrAdmin || !audience.reaches) return;
    const verdicts = await Promise.all(PROJECT_FOLDER_ACTIONS.map((action) => authorize(actor, action, { type: 'project', id: projectId })));
    const has = projectFolderAudienceLevel('person', (action) => verdicts[PROJECT_FOLDER_ACTIONS.indexOf(action)]!.allowed);
    const byRole = Math.max(rank(base.get(WORKSPACE)), ...[...audience.roleIds].map((id) => rank(base.get(`role:${id}`))));
    if (rank(has) > byRole) base.set(`user:${userId}`, has!);
    else if (rank(has) < byRole) narrowed++;
  });
  return narrowed;
}

/** The access question of `moved` files beside the `held` ones, both by repository path. */
export function accessInput(world: AccessWorld, moved: ReadonlyArray<{ path: string; from: string[] }>, held: readonly string[]): AccessInput {
  const tree = (path: string) => levelTreePath(path, world.root);
  const files: TreeFile[] = moved.map(({ path, from }) => ({ tree: tree(path), from }));
  return {
    root: CONFIG_TREE_ROOT,
    rows: world.rows,
    moved: files,
    held: [...new Set(held.map(tree))],
    fixed: world.fixed,
    base: world.base,
    shares: world.shares,
    treeOf: (drivePath) => {
      const to = destinationOf(drivePath);
      if (to?.store !== 'config') return null;
      return to.path ? tree(to.path) : CONFIG_TREE_ROOT;
    },
  };
}

export interface RowChange {
  audience: string;
  path: string;
  /** Null: the row goes. */
  level: TreeLevel | null;
}

/** The rows `plan` adds, changes and removes. */
export function rowChanges(world: AccessWorld, plan: AccessPlan): RowChange[] {
  const out: RowChange[] = [];
  for (const [audience, after] of plan.after) {
    const own = world.rows.filter((row) => row.audience === audience);
    const at = (path: string) => own.filter((r) => r.path === path).reduce<TreeLevel | null>((best, r) => (rank(r.level) > rank(best) ? r.level : best), null);
    for (const [path, level] of after) if (at(path) !== level) out.push({ audience, path, level });
    for (const path of new Set(own.map((r) => r.path))) if (!after.has(path)) out.push({ audience, path, level: null });
  }
  return out;
}

/** Store `changes`. A row that changes keeps its source; a new one is a person's (`manual`), so its managers can change it. The caller holds the grant lock. */
export async function writeAccess(project: Pick<ProjectRow, 'accountId' | 'projectId'>, world: AccessWorld, changes: readonly RowChange[]): Promise<void> {
  const { accountId, projectId } = project;
  for (const { audience, path, level } of changes) {
    const existing = world.rows.filter((row) => row.audience === audience && row.path === path);
    if (!level) {
      for (const row of existing) await removeConfigGrant(accountId, row.grantId);
      continue;
    }
    const [type, id] = audience === WORKSPACE ? (['project', projectId] as const) : (audience.split(':') as ['role' | 'user' | 'group' | 'agent', string]);
    await setConfigGrant({ accountId, projectId, path, principal: { type, id }, level, source: (existing[0]?.source as 'manual' | 'system' | 'seed' | undefined) ?? 'manual', grantedBy: null });
  }
}
