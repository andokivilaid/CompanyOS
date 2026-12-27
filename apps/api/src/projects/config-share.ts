/**
 * Sharing a path of the config tree (Drive-style Access Plan A2.5, decision
 * AD18), for the Drive access routes (drives/routes.ts) while `path_access`
 * is on: `/Config/agents`, `/Config/skills`, `/Config` and every path below them.
 *
 * - A share is a config grant (`object_type = 'config'`, iam/path-access.ts
 *   `setConfigGrant`), to a person, a team or an agent, at read, write or
 *   manage. Never a Files grant (T7).
 * - Who may share: a principal with manage at the path, or a workspace owner
 *   or admin. A session never shares (the route refuses it first). A
 *   workspace key shares only where its scope holds the path's write action
 *   (a key never exceeds its scope; the owner's role does not widen it).
 * - A path takes the level of its level tree path (iam/path-access.ts
 *   `levelTreeOf`): `/Config/agents/<n>.md` is decided at
 *   `/Config/agents/<n>.yaml`, so it is shared there, never on its own path.
 * - The agent and skill read scope applies: a path of an agent or a skill
 *   IAM closes to the caller, with no grant that opens it, is at none and
 *   answers 404, owner and admin aside (IAM closes nothing to them). A
 *   caller to whom IAM closes an agent never manages `/Config/agents` by its
 *   role: a share of it would open that agent.
 * - The path must exist at the config head: a file or a folder the served
 *   version holds, or a top folder of the tree.
 * - The listing shows the grants on the path and on every folder above it,
 *   and the role rule as "general access", computed per request and never
 *   stored (like `/Project`): who holds the path's write action gets write
 *   (manage in `/Config/agents`), everyone else with project access reads it.
 * - Stored general access (Drive-style Access Plan A2.12, decisions AD38,
 *   AD40, AD43; iam/path-access.ts `generalAccessOn`): the listing also
 *   shows the general access rows on the path and above it
 *   (`generalRows`), and `general` is computed from them. A person who may
 *   share the path sets the workspace's level there, or a role's on a top
 *   folder ({@link setGeneralAccess}, `source = 'manual'`).
 * - Removing a grant is never refused for what it takes from an agent (T15
 *   is gone with A5.2): in view mode each session's box holds its agent's
 *   view, read from the grants of now, and a grant written or removed for an
 *   agent converges its running boxes (`notifyConfigViewChanged`, through
 *   iam/assignments.ts `followAssignment`).
 */
import type { Actor } from '../iam/actor';
import { PROJECT_ACTIONS } from '../iam/actions';
import { authorize, objectRuleFor, workspaceRoleFor } from '../iam/authorize';
import { loadSystemRoles } from '../iam/catalog';
import { isConfigRoleAudience } from '../iam/assignments';
import { accountCustomRoles } from '../iam/role-read';
import { groupRows } from '../iam/group-read';
import { keyScopeAllows } from '../iam/key-scope';
import { workspaceMembersAmong } from '../iam/membership-read';
import { isUuid } from '../shared/validate';
import {
  CONFIG_TREE,
  type ConfigGrantRow,
  type ConfigWriteAction,
  configTreeSource,
  configRoleRuleLevel,
  configRoleRuleOthersLevel,
  configShareLevel,
  configTreeWriteAction,
  type GeneralAccessRow,
  type ShownGeneralRow,
  generalAccessOn,
  grantLevel,
  levelTreeOf,
  listConfigGrants,
  listConfigRows,
  loadConfigPrincipal,
  pathAccessSeedOf,
  type PathLevel,
  removeConfigGrant,
  setConfigGrant,
  skillIdsOfTree,
  withConfigGrantLock,
} from '../iam/path-access';
import { pathWithinFolder, type FolderLevel, type FolderPrincipalType } from '../drives/folders';
import { findConfigVolume, statConfigPath } from './config-volume';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import { loadProjectRow } from './lib/project-access';

/** What the caller sees and may do at one config tree path. */
export interface ConfigShareView {
  /** The served config holds the path (a top folder always). */
  exists: boolean;
  /** The tree path whose grants decide the path (`levelTreeOf`): the path itself, or its agent's file. */
  decidedAt: string;
  /** The caller's level there: its rule and its grants, at `decidedAt`. */
  level: PathLevel;
  /** A workspace owner or admin: sees every config path (AD18). */
  ownerOrAdmin: boolean;
  /** The caller may change who reaches the path: manage there, or an owner or admin, inside its key's scope. */
  mayShare: boolean;
  /** The acting workspace key's scope does not hold the path's write action: it shares nothing there. */
  outOfKeyScope: boolean;
  /** The config grants on `decidedAt` and on every folder above it. */
  grants: ConfigGrantRow[];
  /**
   * The role rule at the path: who holds `action` has `level`; everyone else with project access (a plain member) has
   * `others` (`configRoleRuleOthersLevel`: read in `/Config/agents`, none in `/Config/skills` and `/Config`). With stored general
   * access ({@link generalLegacyOf}): computed from `generalRows`.
   */
  general: { action: ConfigWriteAction; level: FolderLevel; others: 'read' | 'none' };
  /** Stored general access decides a person's rule in the workspace (A2.12, iam/path-access.ts `generalAccessOn`). */
  generalOn: boolean;
  /**
   * With `generalOn`: the general access rows on `decidedAt` and on every
   * folder above it, the rows at "Can list" (AD82) among them. Empty
   * otherwise.
   */
  generalRows: ShownGeneralRow[];
}

/**
 * The deprecated `general` of a view with stored general access (A2.12),
 * computed from `rows` (the general rows on the path and above it): `level`
 * the best level a general row gives there, at least read; `others` the
 * workspace row's, as read or none (a workspace row at write or manage reads
 * as read: the field names no higher level). `general[]` names each row.
 */
export function generalLegacyOf(rows: readonly GeneralAccessRow[], at: string): { level: FolderLevel; others: 'read' | 'none' } {
  const best = grantLevel(rows, at);
  const others = grantLevel(
    rows.filter((r) => r.audience === 'workspace'),
    at,
  );
  return { level: best === 'none' ? 'read' : best, others: others === 'none' ? 'none' : 'read' };
}

/** The caller's view of tree path `tree` of `projectId`'s config ({@link ConfigShareView}). */
export async function configShareView(actor: Actor, projectId: string, tree: string): Promise<ConfigShareView> {
  const row = await loadProjectRow(projectId);
  const root = row?.manifestPath ?? 'kortix.yaml';
  const at = levelTreeOf(tree, root);
  const action = configTreeWriteAction(at, root);
  const ruleGeneral = { action, level: configRoleRuleLevel(at) as FolderLevel, others: configRoleRuleOthersLevel(at, root) };
  if (!row) {
    return { exists: false, decidedAt: at, level: 'none', ownerOrAdmin: false, mayShare: false, outOfKeyScope: false, grants: [], general: ruleGeneral, generalOn: false, generalRows: [] };
  }
  const generalOn = generalAccessOn(row.metadata);
  const project = { type: 'project' as const, id: projectId };
  const [exists, principal, writes, reads, role, rows, agents, skills] = await Promise.all([
    configTreeExists(row, tree, root),
    loadConfigPrincipal(actor, projectId, { general: generalOn }),
    authorize(actor, action, project),
    authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, project),
    workspaceRoleFor(actor, projectId),
    generalOn ? listConfigRows(projectId) : listConfigGrants(projectId).then((grants) => ({ grants, general: [] as GeneralAccessRow[], listed: [] })),
    objectRuleFor(actor, projectId, 'agent'),
    objectRuleFor(actor, projectId, 'skill'),
  ]);
  const all = rows.grants;
  // A borrowed session another person reaches acts for no one person (AD85, iam/path-access.ts `withGeneralAccess`):
  // the workspace's rows only, and no owner or admin.
  const seen = (r: { path: string; audience: string }) => pathWithinFolder(at, r.path) && (!principal.othersReach || r.audience === 'workspace');
  const generalRows = rows.general.filter(seen);
  const general = generalOn ? { action, ...generalLegacyOf(generalRows, at) } : ruleGeneral;
  // AD82: the "Can list" rows show beside the others; they give no level, so `general` above leaves them out.
  const listedRows = rows.listed.filter(seen);
  const seeded = pathAccessSeedOf(row.metadata) !== null;
  const may = (a: string) => (a === action && writes.allowed) || (a === PROJECT_ACTIONS.PROJECT_FILE_READ && reads.allowed);
  // The read scope (projects/lib/project-resources.ts): the agent or the skill a path belongs to, by name.
  const closed = closedName(at, (name) => !agents.usable(name), (slug) => !skills.usable(slug));
  const raw = configShareLevel(at, root, may, { ...principal, seeded }, { closed, holdsClosed: holdsClosedAgents(at, agents.everyUsable) });
  // A session that acts as its person (My Kortix) reads at most (OQ1).
  const level: PathLevel = principal.kind === 'borrowed' && raw !== 'none' ? 'read' : raw;
  const ownerOrAdmin = !principal.othersReach && (role === 'owner' || role === 'admin');
  // A workspace key changes who reaches a path only where its scope holds the path's write action.
  const inScope = !principal.keyScopes || keyScopeAllows(principal.keyScopes, action);
  return {
    exists,
    decidedAt: at,
    level,
    ownerOrAdmin,
    mayShare: inScope && (level === 'manage' || ownerOrAdmin),
    outOfKeyScope: !inScope,
    grants: all.filter((g): g is ConfigGrantRow => g.grantId !== undefined && g.source !== undefined && pathWithinFolder(at, g.path)),
    general,
    generalOn,
    generalRows: [...generalRows, ...listedRows],
  };
}

/**
 * The tree paths of `trees` that `actor` may share (AD18, as
 * {@link ConfigShareView}'s `mayShare` decides it): manage at the path, or a
 * person or service account that is a workspace owner or admin, inside its
 * key's scope. An agent counts by its level only, and a session that acts as
 * its person (My Kortix) reads at most, so it shares none. A renamed
 * agent's grants move only to these (config-grant-upkeep.ts): a moved grant
 * is one its writer makes. Reads the caller's facts once, and asks each write
 * action once.
 */
export async function shareableTrees(actor: Actor, projectId: string, trees: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (trees.length === 0) return out;
  const row = await loadProjectRow(projectId);
  if (!row) return out;
  const root = row.manifestPath ?? 'kortix.yaml';
  const project = { type: 'project' as const, id: projectId };
  const [principal, reads, role, agents, skills] = await Promise.all([
    loadConfigPrincipal(actor, projectId, { general: generalAccessOn(row.metadata) }),
    authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, project),
    workspaceRoleFor(actor, projectId),
    objectRuleFor(actor, projectId, 'agent'),
    objectRuleFor(actor, projectId, 'skill'),
  ]);
  const seeded = pathAccessSeedOf(row.metadata) !== null;
  const ownerOrAdmin = (principal.kind === 'person' || principal.kind === 'service_account') && (role === 'owner' || role === 'admin');
  const writes = new Map<string, boolean>();
  for (const tree of new Set(trees)) {
    const at = levelTreeOf(tree, root);
    const action = configTreeWriteAction(at, root);
    if (!writes.has(action)) writes.set(action, (await authorize(actor, action, project)).allowed);
    const may = (a: string) => (a === action && writes.get(action) === true) || (a === PROJECT_ACTIONS.PROJECT_FILE_READ && reads.allowed);
    const closed = closedName(at, (name) => !agents.usable(name), (slug) => !skills.usable(slug));
    const raw = configShareLevel(at, root, may, { ...principal, seeded }, { closed, holdsClosed: holdsClosedAgents(at, agents.everyUsable) });
    const level: PathLevel = principal.kind === 'borrowed' && raw !== 'none' ? 'read' : raw;
    const inScope = !principal.keyScopes || keyScopeAllows(principal.keyScopes, action);
    if (inScope && (level === 'manage' || ownerOrAdmin)) out.add(tree);
  }
  return out;
}

/**
 * Whether `actor` shares as a workspace owner or admin (AD18): a person or a
 * service account with that role, never an agent or a session. A renamed
 * agent's Files shares move only then (config-grant-upkeep.ts).
 */
export async function sharesAsOwner(actor: Actor, projectId: string): Promise<boolean> {
  const { kind } = await loadConfigPrincipal(actor, projectId);
  if (kind !== 'person' && kind !== 'service_account') return false;
  const role = await workspaceRoleFor(actor, projectId);
  return role === 'owner' || role === 'admin';
}

/**
 * Whether folder `at` holds the agent files while IAM closes an agent to the
 * caller (`everyUsable` false): `/Config/agents`, and `/Config` above it
 * (decision AD81). A share there would open what the caller cannot see, so
 * the rule gives it write at most.
 */
function holdsClosedAgents(at: string, everyUsable: boolean): boolean {
  return !everyUsable && pathWithinFolder(CONFIG_TREE.agents, at);
}

/**
 * Whether level tree path `at` belongs to an agent or a skill the read scope
 * closes: `/Config/agents/<name>.yaml` (or `.yml`) of a closed agent name, and
 * `/Config/skills/<slug>` or a path below it of a closed skill slug (`skillIdsOfTree`). A top folder
 * belongs to none.
 */
function closedName(at: string, closedAgent: (name: string) => boolean, closedSkill: (slug: string) => boolean): boolean {
  if (at.startsWith(`${CONFIG_TREE.agents}/`)) return closedAgent(at.slice(CONFIG_TREE.agents.length + 1).replace(/\.ya?ml$/i, ''));
  return skillIdsOfTree(at).some(closedSkill);
}

/** A top folder of the tree, or a file or folder the served config version holds. */
async function configTreeExists(row: NonNullable<Awaited<ReturnType<typeof loadProjectRow>>>, tree: string, root: string): Promise<boolean> {
  const path = configTreeSource(tree, root);
  if (path === null) return false;
  const head = await servedConfigVolumeHead(row);
  if (!head) return false;
  if ((Object.values(CONFIG_TREE) as string[]).includes(tree)) return true;
  const cv = await findConfigVolume(row.projectId);
  return !!cv && (await statConfigPath(cv, path, head)) !== null;
}

/** Share tree path `path` with one principal at `level` (a person's share: `source = 'manual'`). The caller checked who may. */
export async function shareConfigPath(input: {
  accountId: string;
  projectId: string;
  path: string;
  principal: { type: FolderPrincipalType; id: string };
  level: FolderLevel;
  grantedBy: string;
}): Promise<string> {
  return withConfigGrantLock(input.projectId, () => setConfigGrant({ ...input, source: 'manual' }));
}

/**
 * Whether a config grant to `principal` can count in `projectId`: a person
 * who reaches the workspace (iam/membership-read.ts `workspaceMembersAmong`:
 * an account owner or admin, any account member of the account's one
 * workspace, a project role, a project group grant; the rule the switch's
 * prune keeps) or a team of the account. The share route refuses
 * any other grantee (400 `grantee_not_in_workspace`): a grant to them would
 * count for nothing, and the next switch would delete it.
 */
export async function configGranteeInWorkspace(accountId: string, projectId: string, principal: { type: 'user' | 'group'; id: string }): Promise<boolean> {
  if (!isUuid(principal.id)) return false;
  if (principal.type === 'user') return [...(await workspaceMembersAmong(accountId, projectId, [principal.id]))].length > 0;
  return (await groupRows({ accountId, groupIds: [principal.id] })).length > 0;
}

/** The config grant `grantId` of `projectId`, or null. */
export async function configGrantById(projectId: string, grantId: string): Promise<ConfigGrantRow | null> {
  const grant = (await listConfigGrants(projectId)).find((g) => g.grantId === grantId);
  return grant?.grantId && grant.source !== undefined ? (grant as ConfigGrantRow) : null;
}

/**
 * The stored general access row `grantId` of `project` (A2.12), or null: no
 * such row, or stored general access is off there (iam/path-access.ts
 * `generalAccessOn`, read from the row: no query while it is off).
 */
export async function configGeneralRowById(project: { projectId: string; metadata: unknown }, grantId: string): Promise<ShownGeneralRow | null> {
  if (!generalAccessOn(project.metadata)) return null;
  const rows = await listConfigRows(project.projectId);
  return rows.general.find((r) => r.grantId === grantId) ?? rows.listed.find((r) => r.grantId === grantId) ?? null;
}

/**
 * Set the general access of tree path `path` for `audience` at `level`
 * (Drive-style Access Plan A2.12, decision AD40; `source = 'manual'`): the
 * whole workspace, on any config path; or the holders of role `id`, on a top
 * folder. Replaces the audience's level there. The caller checked who may
 * (manage there, or a workspace owner or admin; never a session) and that
 * stored general access is on. A role must be the project manager role or a
 * custom role of the account (iam/assignments.ts: 404 otherwise).
 */
export async function setGeneralAccess(input: {
  accountId: string;
  projectId: string;
  path: string;
  audience: { type: 'workspace' } | { type: 'role'; id: string };
  /** `list` ("Can list", AD82): the audience sees names there and below, and opens nothing. */
  level: FolderLevel | 'list';
  grantedBy: string;
}): Promise<string> {
  const principal = input.audience.type === 'workspace' ? { type: 'project' as const, id: input.projectId } : { type: 'role' as const, id: input.audience.id };
  return withConfigGrantLock(input.projectId, () =>
    setConfigGrant({ accountId: input.accountId, projectId: input.projectId, path: input.path, principal, level: input.level, source: 'manual', grantedBy: input.grantedBy }),
  );
}

/**
 * The role id a role's general access names, from what the caller sent
 * (A2.12): a role id as is, or a role key among the roles a general access
 * row may name (iam/assignments.ts `isConfigRoleAudience`: the project
 * Manager role, a custom role of the account; never another account's role).
 * Null when no such role has the key, or when it names a custom role and the
 * Manager role at once: fail closed, the caller passes the id. The write
 * still proves an id is such a role (404 otherwise).
 */
export async function generalRoleIdOf(accountId: string, value: string): Promise<string | null> {
  if (isUuid(value)) return value;
  const [system, custom] = await Promise.all([loadSystemRoles(), accountCustomRoles(accountId)]);
  const roles = [...custom, ...[...system.byId.values()].map((r) => ({ ...r, accountId: null }))];
  const matches = roles.filter((r) => r.key === value && isConfigRoleAudience(r, accountId)).map((r) => r.roleId);
  return matches.length === 1 ? matches[0]! : null;
}

/** The label of each general access row of `rows` by its grant id: "Everyone in the workspace", or the role's name. Reads the account's custom roles only when a row names a role. */
export async function generalRowLabels(accountId: string, rows: readonly ShownGeneralRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const roles = rows.filter((r) => r.audience === 'role');
  const [system, custom] = roles.length > 0 ? await Promise.all([loadSystemRoles(), accountCustomRoles(accountId)]) : [null, []];
  const names = new Map<string, string>(custom.map((r) => [r.roleId, r.name]));
  for (const r of rows) {
    if (r.audience === 'workspace') out.set(r.grantId, GENERAL_WORKSPACE_LABEL);
    else out.set(r.grantId, names.get(r.roleId!) ?? system?.byId.get(r.roleId!)?.name ?? DELETED_ROLE_LABEL);
  }
  return out;
}

/** The label of the workspace's general access row. */
export const GENERAL_WORKSPACE_LABEL = 'Everyone in the workspace';

/** The label of a general access row whose role no longer exists: it reaches no one, and the next switch or seed prunes it. */
export const DELETED_ROLE_LABEL = 'Deleted role';

/** Remove config grant `grantId`. The caller checked who may. */
export async function unshareConfigGrant(accountId: string, projectId: string, grantId: string): Promise<void> {
  await withConfigGrantLock(projectId, () => removeConfigGrant(accountId, grantId));
}
