/**
 * Who can open one folder of Files, as the three choices the access dialog
 * offers, and what Save writes to get there. Pure, so the mapping from the
 * choice to folder grants is tested without a server.
 *
 * The choices map onto the drives API's folder grants (people, teams, agents
 * and the project as principals; `read` < `write` < `manage`):
 *
 * - **Everyone in the project**: a grant to the project on this folder.
 * - **Admins only** (in a person's own folder: **only them**): no grant of this
 *   folder's own. Project admins manage every folder but people's own by
 *   their role; nobody else, and no session, gets it.
 * - **Specific people, teams or agents**: one grant each. A grant to an agent
 *   mounts the folder in every session of that agent.
 *
 * Grants inherit down the tree and only add: a folder cannot take away what a
 * folder above it gives. Those grants are shown, never edited here. A grant
 * Kortix derives on each request (`grantId: null`) is shown and never edited
 * either: the caller's level on `/Project`, which follows repository access,
 * or on a Space's, a Bot's or an agent's own folder. No row stores it, so
 * nothing removes it.
 */
import { PROJECT_FOLDER_DIR, WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';
import type { FolderAccessView, FolderGeneralAccessRow, FolderGeneralLevel, FolderGrant, FolderLevel, FolderShareInput } from '@kortix/sdk';

/**
 * Who opens the folder. `derived`: nothing is shared on it, and a grant Kortix
 * derives covers it (`derivedReason` says which): `/Project` follows repository
 * access, so it is never "admins only".
 */
export type FolderAudienceMode = 'everyone' | 'restricted' | 'specific' | 'derived';

/** The three choices the access dialog offers: a derived audience is a fact, not a choice. */
export type FolderShareMode = Exclude<FolderAudienceMode, 'derived'>;

/** Why Kortix gives a derived grant: `repository` in `/Project`; `kortix` for a Space's, a Bot's or an agent's own folder. */
export type DerivedReason = 'repository' | 'kortix';

/** One named principal on the folder: a person, a team, or an agent (by name). */
export interface NamedAccess {
  type: 'user' | 'group' | 'agent';
  /** A user or team id; for an agent, its name (what the share API takes). */
  id: string;
  label: string;
  level: FolderLevel;
  /** Set when the grant already exists on this folder. */
  grantId?: string;
}

interface FolderAudience {
  mode: FolderAudienceMode;
  everyoneLevel: FolderLevel;
  /** This folder's own grant to everyone in the project. */
  everyoneGrant: FolderGrant | null;
  /** This folder's own grants to people, teams and agents. */
  named: NamedAccess[];
  /** This folder's own grants Kortix derives (`grantId: null`): shown, never edited. */
  derived: FolderGrant[];
  /** Grants made on folders above, nearest first. */
  inherited: FolderGrant[];
  /** A grant to everyone made above: the folder cannot be narrowed here. */
  inheritedEveryone: FolderGrant | null;
  /** The person whose own folder this is (or lies in), when it is one. */
  owner: FolderGrant | null;
  /** Why the nearest grant Kortix derives on or above this folder exists; null when none covers it. */
  derivedReason: DerivedReason | null;
}

export interface FolderAccessDraft {
  mode: FolderShareMode;
  everyoneLevel: FolderLevel;
  named: NamedAccess[];
}

/** What one Save writes: shares (a new grant or a new level) first, then the grants it stops. */
export interface FolderAccessPlan {
  /** `list` ("Can list", AD82) only for general access: everyone in the workspace or a role. */
  put: Array<{ principalType: FolderShareInput['principalType']; principalId?: string; level: FolderGeneralLevel }>;
  remove: string[];
}

const ownerGrant = (g: FolderGrant) => g.system && g.principalType === 'user' && g.level === 'manage';

/** Kortix derives the grant on each request: no stored row (an API before 2026-12-11 omitted the key). */
export const isDerivedGrant = (g: FolderGrant) => !g.grantId;

/** `path` is the project folder (`/Project`) or lies in it: it follows repository access once the import made it. */
export function inProjectFolder(path: string): boolean {
  return path === PROJECT_FOLDER_DIR || path.startsWith(`${PROJECT_FOLDER_DIR}/`);
}

/** Why Kortix gives a derived grant: `/Project`, and `/Memory` with one tree, follow repository access; any other is Kortix's own (a Space's, a Bot's, an agent's folder). */
export function derivedFrom(g: Pick<FolderGrant, 'path'>): DerivedReason {
  return inProjectFolder(g.path) || g.path === WORKSPACE_MEMORY_FOLDER_DIR ? 'repository' : 'kortix';
}

/** A row's React key: the grant's id, or for one Kortix derives (one per principal and path) those two. */
export function grantKey(g: FolderGrant): string {
  return g.grantId || `derived:${g.principalType}:${g.principalId}:${g.path}`;
}

export function namedKey(n: Pick<NamedAccess, 'type' | 'id'>): string {
  return `${n.type}:${n.id}`;
}

export function folderAudience(grants: readonly FolderGrant[]): FolderAudience {
  const own = grants.filter((g) => !g.inherited);
  const inherited = grants.filter((g) => g.inherited);
  const everyone = own.find((g) => g.principalType === 'project') ?? null;
  const named: NamedAccess[] = own
    .filter((g) => g.principalType !== 'project' && !ownerGrant(g) && !isDerivedGrant(g))
    .map((g) => ({
      type: g.principalType as NamedAccess['type'],
      // The share API names an agent by its name, which is the grant's label.
      id: g.principalType === 'agent' ? g.label : g.principalId,
      label: g.label,
      level: g.level,
      grantId: g.grantId ?? undefined,
    }));
  // The API lists grants nearest first: the first derived one is the folder's own or the closest above.
  const derived = grants.find(isDerivedGrant);
  const derivedReason = derived ? derivedFrom(derived) : null;
  return {
    mode: everyone ? 'everyone' : named.length > 0 ? 'specific' : derivedReason ? 'derived' : 'restricted',
    everyoneLevel: everyone?.level ?? 'write',
    everyoneGrant: everyone,
    named,
    derived: own.filter(isDerivedGrant),
    inherited,
    inheritedEveryone: inherited.find((g) => g.principalType === 'project') ?? null,
    owner: grants.find(ownerGrant) ?? null,
    derivedReason,
  };
}

/**
 * What Save writes to take the folder from `current` to `draft`. Grants are
 * written before any is removed; every write is checked by the server.
 */
export function planFolderAccess(current: FolderAudience, draft: FolderAccessDraft): FolderAccessPlan {
  const put: FolderAccessPlan['put'] = [];
  const remove: string[] = [];
  const everyone = current.everyoneGrant;

  if (draft.mode === 'everyone') {
    if (!everyone || everyone.level !== draft.everyoneLevel) put.push({ principalType: 'project', level: draft.everyoneLevel });
  } else if (everyone?.grantId) {
    remove.push(everyone.grantId);
  }

  // Admins only: nobody named keeps a grant of this folder's own.
  const wanted = draft.mode === 'restricted' ? [] : draft.named;
  const before = new Map(current.named.map((n) => [namedKey(n), n]));
  const after = new Map(wanted.map((n) => [namedKey(n), n]));
  for (const [key, n] of after) {
    const was = before.get(key);
    if (!was || was.level !== n.level) put.push({ principalType: n.type, principalId: n.id, level: n.level });
  }
  for (const [key, n] of before) if (!after.has(key) && n.grantId) remove.push(n.grantId);
  return { put, remove };
}

// ─── With `path_access` on (Drive-style Access Plan A6.2) ──────────────────

/** AD82: none < list < read < write < manage. "Can list" shows names and opens nothing. */
const LEVEL_RANK: Record<FolderGeneralLevel | 'none', number> = { none: 0, list: 1, read: 2, write: 3, manage: 4 };

/** The higher of two levels; `none` is below `list`, `list` below `read`. */
export function maxLevel<L extends FolderGeneralLevel | 'none'>(a: L, b: L): L {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

/** `a` is below `b`; `none` is below `list`, `list` below `read`. */
export function levelBelow(a: FolderGeneralLevel | 'none', b: FolderGeneralLevel | 'none'): boolean {
  return LEVEL_RANK[a] < LEVEL_RANK[b];
}

/**
 * The workspace config in Files with `path_access` on (decision AD81): one
 * folder, `/Config`, that mirrors the repository path for path
 * (`/Config/kortix.yaml`, `/Config/agents/<name>.yaml`,
 * `/Config/skills/<slug>/SKILL.md`). Its area folders `/Config/agents` and
 * `/Config/skills` keep their own rule terms. The API's `CONFIG_TREE`
 * (iam/path-access.ts) has the same values.
 */
export const CONFIG_TREE = { agents: '/Config/agents', skills: '/Config/skills', config: '/Config' } as const;

/** The root of the config tree: `/Config`, the whole repository. The Files root lists it as the one config folder. */
export const CONFIG_TREE_ROOT: string = CONFIG_TREE.config;

/** The area folders of the config tree. The API never moves, renames or deletes them. */
export const CONFIG_TREE_FOLDERS: readonly string[] = [CONFIG_TREE.agents, CONFIG_TREE.skills, CONFIG_TREE.config];

/** `path` is `folder` or lies in it (exact case). */
const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * `path` is in the config tree with `path_access` on (AD81): `/Config` and
 * everything in it. `/Agents/<agent>/` is each agent's own Files folder, as
 * `/Users/<name>/` is a person's: no config.
 */
export function isConfigTreePath(path: string): boolean {
  return within(path, CONFIG_TREE_ROOT);
}

/**
 * Whether a role's general access row can stand on config path `path`
 * (AD40, AD81): an area folder (`/Config`, `/Config/agents`,
 * `/Config/skills`) or an entry directly in `/Config` (`/Config/workflows`,
 * `/Config/kortix.yaml`). Any other path answers 400
 * `general_role_top_folder_only`. The API's `isGeneralRoleTree` gives the
 * same answer.
 */
export function isGeneralRoleTree(path: string): boolean {
  if (CONFIG_TREE_FOLDERS.includes(path)) return true;
  const rest = path.startsWith(`${CONFIG_TREE_ROOT}/`) ? path.slice(CONFIG_TREE_ROOT.length + 1) : '';
  return rest !== '' && !rest.includes('/');
}

/** `foo` for `/Config/agents/foo.yaml` (or `.yml`): the agent a definition file defines; null for any other path. */
export function agentOfDefinitionPath(path: string): string | null {
  if (!path.startsWith(`${CONFIG_TREE.agents}/`)) return null;
  return /^([^/]+)\.ya?ml$/i.exec(path.slice(CONFIG_TREE.agents.length + 1))?.[1] ?? null;
}

/** `/Config/agents` or an agent's definition `/Config/agents/<name>.yaml`. */
export function isAgentDefinitionPath(path: string): boolean {
  return path === CONFIG_TREE.agents || agentOfDefinitionPath(path) !== null;
}

/**
 * Whom general access at a config path reaches (decision AD45): on
 * `/Config/agents` each person reaches only the agents they may use
 * (`agents`); on `/Config/agents/<n>.yaml` only the people who may use `<n>`
 * (`agentUsers`); elsewhere everyone in the workspace.
 */
export type GeneralAudience = { kind: 'workspace' } | { kind: 'agents' } | { kind: 'agentUsers'; agent: string };

export function generalAudienceAt(path: string): GeneralAudience {
  if (path === CONFIG_TREE.agents) return { kind: 'agents' };
  const agent = agentOfDefinitionPath(path);
  return agent ? { kind: 'agentUsers', agent } : { kind: 'workspace' };
}

/**
 * The server answered `view` for a config path. A Files folder carries
 * general access too since AD82 (its "Can list" rows), so the path decides.
 */
export function isConfigAccess(view: Pick<FolderAccessView, 'path' | 'generalAccess' | 'general'>): boolean {
  return isConfigTreePath(view.path) && (view.generalAccess !== undefined || view.general !== undefined);
}

/**
 * A Files folder's "Can list" for everyone in the workspace (AD82), as the
 * share dialog edits it: `takes` when the server serves the folder's general
 * access rows (`path_access` on, a folder that takes one); this folder's own
 * row; and the nearest row above, which a folder below cannot take away.
 */
export function filesListAudience(view: Pick<FolderAccessView, 'path' | 'general'>): {
  takes: boolean;
  own: FolderGeneralAccessRow | null;
  inherited: FolderGeneralAccessRow | null;
} {
  const rows = isConfigTreePath(view.path) ? undefined : view.general;
  const list = (rows ?? []).filter((r) => r.principalType === 'workspace' && r.level === 'list');
  return {
    takes: rows !== undefined,
    own: list.find((r) => !r.inherited) ?? null,
    // The nearest folder above: the longest path.
    inherited: list.filter((r) => r.inherited).sort((a, b) => b.path.length - a.path.length)[0] ?? null,
  };
}

/** What Save writes for a Files folder's "Can list" (AD82): add this folder's row, or remove it. */
export function planFilesList(current: ReturnType<typeof filesListAudience>, listed: boolean): FolderAccessPlan {
  if (listed && !current.own && !current.inherited) return { put: [{ principalType: 'workspace', level: 'list' }], remove: [] };
  if (!listed && current.own?.grantId) return { put: [], remove: [current.own.grantId] };
  return { put: [], remove: [] };
}

/** Whom the share picker offers. */
export type SharePrincipalKind = 'member' | 'group' | 'agent';

/**
 * Whom a path can be shared with, as the share API takes them:
 * - `path_access` off: agents only (today's dialog).
 * - a config path: people, teams and agents.
 * - a Files folder, `/Project` included (decision AD98): people and teams,
 *   plus agents while `shared_drives` is on (else an agent share answers 403
 *   `feature_disabled`).
 */
export function sharePrincipalKinds(input: { pathAccess: boolean; sharedDrives: boolean; config: boolean; path: string }): SharePrincipalKind[] {
  if (!input.pathAccess) return ['agent'];
  if (input.config) return ['member', 'group', 'agent'];
  return ['member', 'group', ...(input.sharedDrives ? (['agent'] as const) : [])];
}

/** One general access row of a config path as the dialog edits it: everyone in the workspace, or the holders of one role. */
export interface GeneralAccessDraft {
  /** The role id; null for everyone in the workspace. */
  roleId: string | null;
  label: string;
  level: FolderGeneralLevel;
  /** Set when the row is stored on this path. */
  grantId?: string;
}

/** A config path's access, as the dialog edits it. */
export interface ConfigAccessDraft {
  named: NamedAccess[];
  /** Everyone in the workspace: the level of this path's own row, `none` without one. `list` is "Can list" (AD82). */
  workspace: FolderGeneralLevel | 'none';
  /** The roles that get more here: this path's own rows (only where {@link isGeneralRoleTree} holds). */
  roles: GeneralAccessDraft[];
}

interface ConfigAudience extends ConfigAccessDraft {
  /** This path's own grants Kortix keeps (`system`): shown, never edited. */
  fixed: FolderGrant[];
  /** This path's own row for everyone in the workspace. */
  workspaceGrantId: string | null;
  /** What everyone in the workspace gets from a folder above, and where. */
  workspaceInherited: { level: FolderGeneralLevel | 'none'; path: string | null };
  /** Role rows set on a folder above. */
  rolesInherited: FolderGeneralAccessRow[];
  /** Grants made on folders above, nearest first. */
  inherited: FolderGrant[];
  /** The workspace stores general access (A2.12): the rows are shown and edited. */
  generalStored: boolean;
}

/**
 * A config path's access from the server's answer: its own grants to people,
 * teams and agents, the ones Kortix keeps apart (`system`), the grants above
 * it, and its general access (`general`). No person's own folder and no
 * derived grant live in the config tree.
 */
export function configAudience(view: Pick<FolderAccessView, 'grants' | 'general'>): ConfigAudience {
  const own = view.grants.filter((g) => !g.inherited && g.grantId && g.principalType !== 'project');
  const named: NamedAccess[] = own
    .filter((g) => !g.system)
    .map((g) => ({
      type: g.principalType as NamedAccess['type'],
      id: g.principalType === 'agent' ? g.label : g.principalId,
      label: g.label,
      level: g.level,
      grantId: g.grantId ?? undefined,
    }));
  const general = view.general ?? [];
  const ownWorkspace = general.find((r) => !r.inherited && r.principalType === 'workspace') ?? null;
  const above = general.filter((r) => r.inherited && r.principalType === 'workspace');
  const best = above.reduce<FolderGeneralAccessRow | null>((b, r) => (!b || levelBelow(b.level, r.level) ? r : b), null);
  return {
    named,
    fixed: own.filter((g) => g.system),
    workspace: ownWorkspace?.level ?? 'none',
    workspaceGrantId: ownWorkspace?.grantId ?? null,
    workspaceInherited: { level: best?.level ?? 'none', path: best?.path ?? null },
    roles: general
      .filter((r) => !r.inherited && r.principalType === 'role' && r.principalId)
      .map((r) => ({ roleId: r.principalId, label: r.label, level: r.level, grantId: r.grantId })),
    rolesInherited: general.filter((r) => r.inherited && r.principalType === 'role'),
    inherited: view.grants.filter((g) => g.inherited),
    generalStored: view.general !== undefined,
  };
}

/** What everyone in the workspace gets on the path: its own row, or the best row above. */
export function workspaceLevel(audience: Pick<ConfigAudience, 'workspace' | 'workspaceInherited'>): FolderGeneralLevel | 'none' {
  return maxLevel(audience.workspace, audience.workspaceInherited.level);
}

/**
 * The own row everyone in the workspace needs for level `level` here: none
 * when a folder above gives it already (rows only add, so a row here at or
 * below that level changes nothing).
 */
export function workspaceRowFor(audience: Pick<ConfigAudience, 'workspaceInherited'>, level: FolderGeneralLevel | 'none'): FolderGeneralLevel | 'none' {
  return levelBelow(audience.workspaceInherited.level, level) ? level : 'none';
}

/**
 * What Save writes to take a config path from `current` to `draft`: grants
 * to people, teams and agents, then everyone in the workspace, then the
 * roles. Writes before removals; the server checks every one.
 */
export function planConfigAccess(current: ConfigAudience, draft: ConfigAccessDraft): FolderAccessPlan {
  const named = planFolderAccess(
    { ...folderAudience([]), named: current.named },
    { mode: 'specific', everyoneLevel: 'write', named: draft.named },
  );
  const put = [...named.put];
  const remove = [...named.remove];
  if (draft.workspace !== 'none' && draft.workspace !== current.workspace) put.push({ principalType: 'workspace', level: draft.workspace });
  if (draft.workspace === 'none' && current.workspaceGrantId) remove.push(current.workspaceGrantId);
  const before = new Map(current.roles.map((r) => [r.roleId, r]));
  const after = new Map(draft.roles.map((r) => [r.roleId, r]));
  for (const [roleId, r] of after) {
    const was = before.get(roleId);
    if (roleId && (!was || was.level !== r.level)) put.push({ principalType: 'role', principalId: roleId, level: r.level });
  }
  for (const [roleId, r] of before) if (!after.has(roleId) && r.grantId) remove.push(r.grantId);
  return { put, remove };
}

/**
 * Decision AD20 (decided 2026-12-11): write on an agent's definition counts
 * only for an agent that holds every grant of that agent; people and teams
 * get a warning, no block. True when Save gives a person, a team, everyone
 * in the workspace or a role write or manage on an agent's definition or on
 * a folder that holds one (`/Config/agents`, and `/Config` above it: access
 * flows down, AD81): they can then change what the agent does with its own
 * access.
 */
export function warnsAgentEdit(path: string, plan: Pick<FolderAccessPlan, 'put'>): boolean {
  const holdsDefinitions = path === CONFIG_TREE_ROOT || isAgentDefinitionPath(path);
  return holdsDefinitions && plan.put.some((p) => p.principalType !== 'agent' && p.level !== 'read' && p.level !== 'list');
}

/**
 * A role general access may name, as the API takes it (iam/assignments.ts
 * `isConfigRoleAudience`): the workspace Manager role, or a custom role of
 * the account. Any other answers 404.
 */
export function isGeneralAccessRole(
  role: { key: string; is_system: boolean; resource_type: string; account_id: string | null },
  accountId: string,
): boolean {
  if (role.is_system || role.account_id === null) return role.resource_type === 'project' && role.key === 'manager';
  return role.account_id === accountId;
}

type ListedRole = { role_id: string; key: string; name: string; is_system: boolean };

/**
 * The id a general access share takes for `role`: a custom role's id; a
 * system role's key. The role list names a system role `builtin:<key>`,
 * which the API does not take (projects/config-share.ts `generalRoleIdOf`
 * takes a stored id or a key).
 */
export function generalRoleId(role: Pick<ListedRole, 'role_id' | 'key' | 'is_system'>): string {
  return role.is_system ? role.key : role.role_id;
}

/**
 * The general access row `row` names `role`. A system role's row carries its
 * stored id, which the role list does not show: it matches by the role's
 * name, which Kortix fixes.
 */
export function rowNamesRole(row: Pick<GeneralAccessDraft, 'roleId' | 'label'>, role: ListedRole): boolean {
  return row.roleId === role.role_id || row.roleId === generalRoleId(role) || (role.is_system && row.label === role.name);
}

/**
 * The path whose access decides a listed item, as the API's `list_only`
 * refusal names it (apps/api/src/iam/path-access.ts `levelTreePath`): any
 * other entry of an agent in `/Config/agents` takes its file's,
 * `/Config/agents/<name>.yaml`. Every other path decides itself.
 */
export function listedDecidingPath(path: string): string {
  const m = /^\/Config\/agents\/([^/]+)(\/.*)?$/.exec(path);
  if (!m || (!m[2] && m[1]!.endsWith('.yaml'))) return path;
  return `/Config/agents/${m[1]!.split('.')[0]}.yaml`;
}
