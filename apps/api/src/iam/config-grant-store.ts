import { actingTokenBinding } from './actor';
import type { Actor } from './actor';
import { authorize, configAudienceOf, objectRuleFor, resolvePrincipal, workspaceRoleFor } from './authorize';
import type { ConfigAudience, Verdict } from './authorize';
import { grantReaches, pathWithinFolder } from '../drives/folders';
import type { FolderGrant, FolderLevel, FolderPrincipalType, FolderSubject } from '../drives/folders';
import type { KeyScopes } from './key-scope';
import { PROJECT_ACTIONS } from './actions';
import { SYSTEM_ACTOR, assignRole, refuseImpersonatedGrantor, revokeAssignment } from './assignments';
import type { TokenBinding } from '../types';
import { and, asc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../shared/db';
import { iamRoles, roleAssignments } from '@kortix/db';
import { objectGrantScoped } from './workspace-scope';
import { sessionIsPersonsAlone } from '../drives/session-reach';
import { CONFIG_TREE, GENERAL_ACCESS_KINDS, LEVEL_BY_ROLE, LIST_ROLE, ROLE_BY_LEVEL, VIA_AGENT_SOURCE, agentTreePath, configPrincipalKind, configWriteAction, gateReadLevel, gateReadsUnder, generalAccessFor, generalOf, grantLevel, grantWithinAgentRules, grantWithinScope, maxLevel, pathLevelAtLeast, personRule, projectAgentAccounts, storedPrincipalType } from './path-level';
import type { ConfigAccessFacts, ConfigGeneralPrincipalType, ConfigPathFacts, ConfigPrincipalKind, ConfigReadRequest, ConfigWriteAction, GeneralAccessRow, GeneralListRow, PathLevel } from './path-level';

/**
 * The config write facts of a change: asks IAM (`ask`: `authorize` on the
 * project) for the write action of each of `targets`, in order and once
 * each, and stops at the first refusal, as the direct routes stop. An action
 * after it is not asked and counts as not held. `verdicts` keeps each answer
 * for the refusal's reason. The facts hold no read scope. `root`: the root
 * manifest's path, whose folder holds the config folders (absent:
 * `kortix.yaml`).
 */
export async function loadConfigWriteFacts(
  targets: readonly string[],
  ask: (action: ConfigWriteAction) => Promise<Verdict>,
  root?: string,
): Promise<{ facts: ConfigPathFacts; verdicts: ReadonlyMap<string, Verdict> }> {
  const verdicts = new Map<string, Verdict>();
  const writes = new Set<string>();
  for (const path of targets) {
    const action = configWriteAction(path, root);
    if (verdicts.has(action)) continue;
    const verdict = await ask(action);
    verdicts.set(action, verdict);
    if (!verdict.allowed) break;
    writes.add(action);
  }
  return { facts: { writes, hidden: null, root }, verdicts };
}

/**
 * The facts of {@link mayUseWorkspaceGit} for `actor` in `projectId`: its
 * kind and config grants ({@link loadConfigPrincipal}) and whether its
 * workspace role is owner or admin. Asked only in view mode.
 */
export async function loadRootAccessFacts(actor: Actor, projectId: string, root: string): Promise<ConfigAccessFacts> {
  const principal = await loadConfigPrincipal(actor, projectId);
  // An agent or a session takes no role at the root: no role read.
  if (principal.kind !== 'person' && principal.kind !== 'service_account') return { ...principal, root };
  return { ...principal, root, ownerOrAdmin: await managesRootByRole(actor, projectId, principal.kind) };
}

/**
 * Whether `actor`'s workspace role is owner or admin, the role that manages
 * the root ({@link rootLevel}). An agent or a session takes no role there:
 * false, with no role read.
 */
export async function managesRootByRole(actor: Actor, projectId: string, kind: ConfigPrincipalKind): Promise<boolean> {
  if (kind !== 'person' && kind !== 'service_account') return false;
  const role = await workspaceRoleFor(actor, projectId);
  return role === 'owner' || role === 'admin';
}

/**
 * Every live config grant of a project: `kortix.role_assignments` rows with
 * `object_type = 'config'` and a tree path as the object id, at the levels of
 * the folder roles. Never a `folder` row: those are the Files grants, which
 * mounts, Drive listings and search read. A grant to a person or a team
 * counts here, unlike in Files.
 */
export async function listConfigGrants(projectId: string): Promise<FolderGrant[]> {
  return (await listConfigRows(projectId)).grants;
}

/** The stored general access rows of a project ({@link GeneralAccessRow}), oldest first. */
export async function listGeneralAccess(projectId: string): Promise<GeneralAccessRow[]> {
  return (await listConfigRows(projectId)).general;
}

/**
 * Every config row of a project, in one read: the config grants to a
 * person, a team or an agent ({@link listConfigGrants}), and the stored
 * general access rows ({@link GeneralAccessRow}). Any other principal kind is
 * skipped.
 */
export async function listConfigRows(projectId: string): Promise<{ grants: FolderGrant[]; general: GeneralAccessRow[]; listed: GeneralListRow[] }> {
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      objectId: roleAssignments.objectId,
      source: roleAssignments.source,
      roleKey: iamRoles.key,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        objectGrantScoped(),
        eq(roleAssignments.scopeId, projectId),
        eq(roleAssignments.objectType, 'config'),
        isNull(iamRoles.accountId),
        or(isNull(roleAssignments.expiresAt), sql`${roleAssignments.expiresAt} > now()`),
      ),
    )
    .orderBy(asc(roleAssignments.createdAt));
  const grants: FolderGrant[] = [];
  const general: GeneralAccessRow[] = [];
  const listed: GeneralListRow[] = [];
  for (const r of rows) {
    // AD82: a "Can list" row is general access only; it never counts as a level.
    if (r.roleKey === LIST_ROLE && r.objectId && (r.principalType === 'project' || r.principalType === 'role')) {
      const audience = r.principalType === 'project' ? 'workspace' : 'role';
      listed.push({ grantId: r.assignmentId, path: r.objectId, level: 'list', audience, roleId: audience === 'role' ? r.principalId : null, source: r.source });
      continue;
    }
    const level = LEVEL_BY_ROLE[r.roleKey];
    if (!level || !r.objectId) continue;
    if (r.principalType === 'project' || r.principalType === 'role') {
      const audience = r.principalType === 'project' ? 'workspace' : 'role';
      general.push({ grantId: r.assignmentId, path: r.objectId, level, audience, roleId: audience === 'role' ? r.principalId : null, source: r.source });
      continue;
    }
    const principalType = r.principalType === 'service_account' ? 'agent' : r.principalType === 'user' || r.principalType === 'group' ? r.principalType : null;
    if (!principalType) continue;
    grants.push({ grantId: r.assignmentId, path: r.objectId, level, principalType, principalId: r.principalId, source: r.source });
  }
  return { grants, general, listed };
}

/**
 * The principal of `actor` with `path_access` on, and the config grants of
 * `projectId` that reach it: a person's to them and to their teams, an
 * agent's or a service account's to its service account. A session never
 * reaches a grant to its person or their teams (decision AD12, as a Drive
 * share): an activated agent session (its service account has a role, and
 * it authorizes as the agent) reaches its service account's grants only; a
 * session-bound PAT, My Kortix and an ungoverned agent session reach none,
 * and their level is the live rule. Reads the project's config grants once
 * (none for a session that reaches none); the token row (a PAT, or an agent's or a bot's token) and the
 * person's teams (only when a grant names a team) come from IAM's memos.
 *
 * `opts.general` (the caller read {@link generalAccessOn} from the project
 * row): a person or a borrowed session also gets its general access
 * ({@link GeneralAccess}): the same one read of the config rows, and who it is
 * for a general row from IAM's memos ({@link configAudienceOf}). A borrowed
 * session still reaches no grant to its person (AD12). Absent: no general
 * access, and the reads are today's.
 */
export async function loadConfigPrincipal(actor: Actor, projectId: string, opts: { general?: boolean } = {}): Promise<Omit<ConfigAccessFacts, 'root'>> {
  const credential = actor.credential;
  // Every token credential: a PAT, and a key or a session token of an agent or a bot (`agent_session`), whose row
  // may carry a key scope (accounts/core/workspace-keys.ts). The kind reads a PAT's binding only.
  const binding = credential.kind === 'pat' || credential.kind === 'agent_session' ? (await actingTokenBinding(actor)).binding : null;
  const kind = configPrincipalKind(credential, credential.kind === 'pat' ? binding : null);
  const agentId =
    credential.kind === 'service_account' || (credential.kind === 'agent_session' && (kind === 'agent' || kind === 'service_account' || credential.activated))
      ? credential.serviceAccountId
      : null;
  // A workspace key's scope caps every level its grants give (`grantWithinScope`).
  const scoped = binding?.scopes ? { keyScopes: binding.scopes } : {};
  // A borrowed session another person reaches acts for no one person (AD85 holds only in the person's own).
  const reach = kind === 'borrowed' && (await borrowedSessionReached(actor, binding)) ? { othersReach: true } : {};
  if (opts.general && GENERAL_ACCESS_KINDS.has(kind)) return { ...(await withGeneralAccess(actor, projectId, kind, agentId, scoped, reach.othersReach === true)), ...reach };
  // A session that acts for its person (`borrowed`) and is no activated agent: the live rule only.
  if (kind === 'borrowed' && agentId === null) return { kind, grants: [], ...reach };
  const rows = await listConfigRows(projectId);
  const grants = rows.grants;
  // An agent or a service account keeps its live rule (AD43), but its removal of a path a general row names still needs manage.
  // AD82: an agent sees the names the workspace's "Can list" rows show, so it can ask for one (`kortix access ask`); its
  // workspace key only where it may read files ({@link keyListsFiles}).
  const listed = opts.general && kind === 'agent' && (await keyListsFiles(actor, projectId, scoped)) ? rows.listed.filter((r) => r.audience === 'workspace').map((r) => r.path) : [];
  const projectGeneral = opts.general ? { projectGeneral: [...rows.general, ...rows.listed], ...(listed.length ? { listed } : {}) } : {};
  if (grants.length === 0) return { kind, grants, projectGrants: grants, ...projectGeneral, ...scoped };
  let subject: FolderSubject;
  if (agentId !== null) {
    subject = { agentId, projectFolderMade: false };
  } else {
    const teams = grants.some((g) => g.principalType === 'group') ? await resolvePrincipal({ type: 'user', id: actor.userId }, actor.accountId) : null;
    subject = { userId: actor.userId, groupIds: new Set(teams?.groupIds ?? []), projectFolderMade: false };
  }
  return { kind, grants: grants.filter((g) => grantReaches(g, subject)), projectGrants: grants, ...projectGeneral, ...scoped };
}

/**
 * Whether a person shared the config tree path with the agent of `actor` at
 * write or manage: a stored `manual` grant on the path or a folder over it. A
 * level the switch derived (`seed`, `system`) is no person's decision about
 * the path, so it does not count; nor does any grant for another kind of
 * caller. The agent boundary asks it (AD100); the save checks the level itself.
 */
export async function agentWriteShares(actor: Actor, projectId: string): Promise<(tree: string) => boolean> {
  const { kind, grants } = await loadConfigPrincipal(actor, projectId);
  const shares = kind === 'agent' ? grants.filter((g) => g.source === 'manual') : [];
  return (tree) => pathLevelAtLeast(grantLevel(shares, tree), 'write');
}

/**
 * Whether a borrowed principal acts for no one person: the session it acts in
 * is not its person's alone (drives/session-reach.ts `sessionIsPersonsAlone`):
 * its token may still name its creator while another member drives it (a
 * question answer, a reaction). Or a personal token that carries an agent
 * grant and no session: it acts for its grant, and no session is its person's
 * (drives/caller-grants.ts `agentGrantWithoutSession`).
 */
async function borrowedSessionReached(actor: Actor, binding: Pick<TokenBinding, 'sessionId'> | null): Promise<boolean> {
  const credential = actor.credential;
  const sessionId = credential.kind === 'agent_session' ? credential.sessionId : (binding?.sessionId ?? null);
  if (!sessionId) return credential.kind === 'pat';
  return !(await sessionIsPersonsAlone(db, sessionId, actor.userId));
}

/**
 * Whether a "Can list" row (AD82) may reach the credential of `actor`. A
 * workspace key acts inside its scope: as a grant ({@link grantWithinScope}),
 * a row reaches it only where it may read files, so its scope holds
 * `project.file.read` and IAM gives it the read. Any other credential: true.
 */
async function keyListsFiles(actor: Actor, projectId: string, scoped: { keyScopes?: KeyScopes }): Promise<boolean> {
  if (!scoped.keyScopes) return true;
  return (await authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, { type: 'project', id: projectId })).allowed;
}

/**
 * {@link loadConfigPrincipal} with stored general access, for a person or a
 * borrowed session: one read of the config rows, and the audience from IAM's
 * memos. A person reaches the grants to them and their teams; a borrowed
 * session none (AD12).
 */
async function withGeneralAccess(
  actor: Actor,
  projectId: string,
  kind: ConfigPrincipalKind,
  agentId: string | null,
  scoped: { keyScopes?: KeyScopes },
  othersReach = false,
): Promise<Omit<ConfigAccessFacts, 'root'>> {
  const [rows, personAudience] = await Promise.all([listConfigRows(projectId), configAudienceOf(actor, projectId)]);
  // A borrowed session another person reaches acts for no one person and reads nothing at its person's level (AD85):
  // the workspace's rows reach it, as they reach an agent; its person's roles and owner or admin manage do not.
  const audience: ConfigAudience = othersReach ? { reaches: personAudience.reaches, ownerOrAdmin: false, roleIds: new Set() } : personAudience;
  const general = generalAccessFor(audience, rows.general);
  // AD82: the "Can list" rows that reach the caller, by the same audience as a general row ({@link keyListsFiles}).
  const listedPaths = (await keyListsFiles(actor, projectId, scoped)) ? generalAccessFor(audience, rows.listed.map((r) => ({ ...r, level: 'read' as const }))).rows.map((r) => r.path) : [];
  const listed = listedPaths.length ? { listed: listedPaths } : {};
  if (kind === 'borrowed' && agentId === null) return { kind, grants: [], general, projectGeneral: [...rows.general, ...rows.listed], ...listed, ...scoped };
  const teams = rows.grants.some((g) => g.principalType === 'group') ? await resolvePrincipal({ type: 'user', id: actor.userId }, actor.accountId) : null;
  const subject: FolderSubject = { userId: actor.userId, groupIds: new Set(teams?.groupIds ?? []), projectFolderMade: false };
  const reached = rows.grants.filter((g) => grantReaches(g, subject));
  // AD83: a person who may use agent X reads X's config and every config path X reads; never more than read.
  const viaAgents = kind === 'person' ? await agentReadGrants(actor, projectId, rows.grants) : [];
  return { kind, grants: [...reached, ...viaAgents], projectGrants: rows.grants, general, projectGeneral: [...rows.general, ...rows.listed], ...listed, ...scoped };
}

/**
 * Decision AD83: the read grants a person gets through the agents they may
 * use (IAM's agent object rule, `objectRuleFor`): read on each such agent's
 * file (`/Config/agents/<name>.yaml`; its folder takes the file's level,
 * {@link levelTreePath}), and read on every config path a config grant
 * gives that agent's service account and the agent itself reads, as its
 * session would with no person behind it: a turned-off or undeclared agent
 * passes nothing on, its own file included; an agent whose rules block or
 * ask its file read passes no shared path on, in `/Config/agents` too; an
 * agent whose IAM leaves `project.file.read` out reads no path outside
 * `/Config/agents` (AD77, {@link grantWithinAgentRules},
 * config-releases/view.ts `agentsOwnReads`), so nobody reads one through it. Write and manage never pass through an agent: each grant
 * is capped at read. Synthetic rows (`source = 'via_agent'`, no grant id):
 * they never show in a share dialog's list of grants, never count as a
 * share, and nobody removes them; they follow the agent's access live, per
 * request.
 */
async function agentReadGrants(actor: Actor, projectId: string, grants: readonly FolderGrant[]): Promise<FolderGrant[]> {
  const [rule, agents] = await Promise.all([objectRuleFor(actor, projectId, 'agent'), projectAgentAccounts(projectId)]);
  const usable = agents.filter((a) => rule.usable(a.agentName));
  const sharedWith = (serviceAccountId: string) => grants.filter((g) => g.principalType === 'agent' && g.principalId === serviceAccountId);
  // What each agent reads on its own: nothing while it is off; what is shared with it, only what its rules read; outside
  // /Config/agents, only what its IAM reads too. Its own file is the person's by IAM's agent rule, while the agent is on.
  const own = await agentsOwnReads(
    projectId,
    usable.map(({ agentName, serviceAccountId }) => {
      const shared = sharedWith(serviceAccountId);
      return { agent: agentName, serviceAccountId, shared: shared.length > 0, files: shared.some((g) => !pathWithinFolder(g.path, CONFIG_TREE.agents)) };
    }),
  );
  const out: FolderGrant[] = [];
  for (const { serviceAccountId, agentName } of usable) {
    const reads = own.get(agentName);
    if (!reads) continue;
    const via = (path: string): FolderGrant => ({ path, level: 'read', principalType: 'agent', principalId: serviceAccountId, source: VIA_AGENT_SOURCE });
    out.push(via(`${CONFIG_TREE.agents}/${agentName}.yaml`));
    if (!reads.shared) continue;
    for (const g of sharedWith(serviceAccountId)) if (grantWithinAgentRules('read', g.path, 'agent', reads.files) !== 'none') out.push(via(g.path));
  }
  return out;
}

/** What the agents of `wanted` read on their own (config-releases/view.ts `agentsOwnReads`); nothing when they cannot be read (fails closed). */
async function agentsOwnReads(
  projectId: string,
  wanted: ReadonlyArray<{ agent: string; serviceAccountId: string; shared: boolean; files: boolean }>,
): Promise<Map<string, { shared: boolean; files: boolean }>> {
  if (wanted.length === 0) return new Map();
  // Loaded here: config-releases/view.ts imports this module.
  const view = await import('../config-releases/view');
  return view.agentsOwnReads(projectId, wanted).catch(() => new Map());
}

/**
 * Whether `actor` is a person whose level reads `request` ({@link gateReadLevel},
 * {@link gateReadsUnder}), for a root manifest at `root`. The
 * `project.file.read` gate of the config content routes asks it after IAM
 * refused the read (Drive-style Access Plan S4, A2.11). A person, or a
 * session that acts as its person (`borrowed`, My Kortix: AD85), which takes
 * the person's rule and general access and never the grants to them
 * ({@link loadConfigPrincipal}, AD12). An agent's or a service account's
 * read right stays its own (its list, its role), so the seed, which freezes
 * every agent's rule into grants, moves no gate (T3). Only with no key
 * scope: a workspace key whose scope leaves the read out stays without it.
 * Reads the project's config grants once.
 */
export async function configLevelReads(actor: Actor, projectId: string, root: string, request: ConfigReadRequest & { general?: boolean }): Promise<boolean> {
  const access = await loadConfigPrincipal(actor, projectId, request.general ? { general: true } : {});
  const { kind, grants, keyScopes, othersReach } = access;
  // A workspace key with a scope acts inside that scope only: neither the rule nor a grant to its person stands for a right it left out.
  // A borrowed session another person reaches reads nothing at its person's level.
  if (!GENERAL_ACCESS_KINDS.has(kind) || othersReach || keyScopes || request.paths.length === 0) return false;
  const general = generalOf(access) ?? undefined;
  if (request.under) return request.paths.every((folder) => gateReadsUnder(folder, root, grants, general));
  return request.paths.every((path) => pathLevelAtLeast(gateReadLevel(path, root, grants, general), 'read'));
}

/**
 * The person's level on agent `name`'s file `/Config/agents/<name>.yaml` when IAM
 * refused `project.agent.write` (the rule's manage term): read by the rule,
 * raised by the config grants that reach them, capped by the acting key's
 * scope ({@link grantWithinScope}). A route that writes an agent's
 * permission lines outside its file (the connector access route, AD13, M4)
 * asks it at manage. Only a person: an agent never gives itself accounts
 * (the grant ceiling does not cover them), and a session never reaches its
 * person's grants. Reads the project's config grants once.
 */
export async function personAgentFileLevel(actor: Actor, projectId: string, name: string, opts: { general?: boolean } = {}): Promise<PathLevel> {
  const access = await loadConfigPrincipal(actor, projectId, opts);
  const { kind, grants, keyScopes } = access;
  if (kind !== 'person') return 'none';
  const tree = agentTreePath(name);
  const action = PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  // Stored general access (A2.12): the person's general rows stand for the rule's read.
  const general = generalOf(access);
  const rule = general ? grantWithinScope(personRule(tree, general), tree, action, keyScopes) : 'read';
  return maxLevel(rule, grantWithinScope(grantLevel(grants, tree), tree, action, keyScopes));
}

/**
 * Give one principal one level on one config tree path, replacing what it
 * had there (the twin of `setFolderGrant`, drives/service.ts): one level per
 * (principal, path), roles `folder-reader|writer|manager`, object type
 * `config`, never a `folder` row (T7). The caller checked who may.
 */
export async function setConfigGrant(input: {
  accountId: string;
  projectId: string;
  path: string;
  /** A person, a team, an agent; or a general access audience (AD40): `project` (its id is the project's), `role`. */
  principal: { type: FolderPrincipalType | ConfigGeneralPrincipalType; id: string };
  /** `list` ("Can list", AD82): general access only, a `project` or a `role` principal. */
  level: FolderLevel | 'list';
  source: 'manual' | 'system' | 'seed';
  grantedBy: string | null;
}): Promise<string> {
  if (input.level === 'list' && input.principal.type !== 'project' && input.principal.type !== 'role') throw new Error('"Can list" is general access only (AD82)');
  refuseImpersonatedGrantor(input.grantedBy, input.accountId);
  const principalType = storedPrincipalType(input.principal.type);
  const assignment = await assignRole(SYSTEM_ACTOR, input.accountId, {
    principal: { type: principalType, id: input.principal.id },
    roleKey: ROLE_BY_LEVEL[input.level],
    scope: { type: 'project', id: input.projectId },
    object: { type: 'config', id: input.path },
    source: input.source,
    grantedBy: input.grantedBy,
  });
  const others = await db
    .select({ id: roleAssignments.assignmentId })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, input.accountId),
        objectGrantScoped(),
        eq(roleAssignments.scopeId, input.projectId),
        eq(roleAssignments.objectType, 'config'),
        eq(roleAssignments.objectId, input.path),
        eq(roleAssignments.principalType, principalType),
        eq(roleAssignments.principalId, input.principal.id),
        ne(roleAssignments.assignmentId, assignment.assignmentId),
      ),
    );
  for (const o of others) await revokeAssignment(SYSTEM_ACTOR, input.accountId, o.id, { skipWriterAuthz: true });
  return assignment.assignmentId;
}

/**
 * Run `fn` in one transaction that holds the project's config grant lock:
 * the seed, a share, and the grants a save keeps in line take turns, so a
 * seed never reads a person's share half written (T20).
 */
export function withConfigGrantLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  return withDbTransaction(async () => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`config-grants:${projectId}`}, 0))`);
    return fn();
  });
}

/** Remove one config grant (audited, the caches dropped). The caller checked who may. */
export async function removeConfigGrant(accountId: string, grantId: string): Promise<void> {
  await revokeAssignment(SYSTEM_ACTOR, accountId, grantId, { skipWriterAuthz: true });
}

/** A stored config grant row: {@link FolderGrant} with its grant id, source and stored principal id. */
export type ConfigGrantRow = FolderGrant & { grantId: string; source: string };

/**
 * The config grants of `projectId` on tree path `path` or below it, or held
 * by one of the service accounts `principals` (an agent's own grants
 * anywhere): the rows a removed path or agent leaves behind (T16).
 */
export async function configGrantsOf(projectId: string, scope: { paths?: readonly string[]; principals?: readonly string[] }): Promise<ConfigGrantRow[]> {
  const paths = scope.paths ?? [];
  const principals = new Set(scope.principals ?? []);
  if (paths.length === 0 && principals.size === 0) return [];
  return (await listConfigGrants(projectId)).filter(
    (g): g is ConfigGrantRow =>
      g.grantId !== undefined &&
      g.source !== undefined &&
      (paths.some((p) => pathWithinFolder(g.path, p)) || (g.principalType === 'agent' && principals.has(g.principalId))),
  );
}
