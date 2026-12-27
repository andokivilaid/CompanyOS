/**
 * The project gates as route handlers call them: they read the request's
 * principal (`actorOf`), its agent-session binding and its `account_id`, and
 * hand plain values to the cores in
 * `project-access.ts` and `project-quota.ts`. Re-exported by `./access`.
 */
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { HTTPException } from 'hono/http-exception';
// Straight from the engine + the actor builder, not the barrel: the barrel is
// replaced wholesale by `mock.module` in several route tests, so every name
// imported from it is a name those stubs must also declare.
import { authorize, assertAuthorized } from '../../iam/authorize';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { SESSION_OWN_HELD_READ_OPERATIONS } from '../../iam/kortix-rules';
import { actorOf, type Actor } from '../../iam/actor';
import { buildDenialError } from '../../iam/denial-message';
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import { canonicalTreePath } from '../../shared/config-folders';
import type { ProjectAccessAction } from '../access';
import type { ConfigStoreProject } from '../config-source';
import type { ConfigTreeCaller } from '../config-tree';
import { authorizeProjectAccess, loadProjectRow, resolveRequestedProjectAccount } from './project-access';
import { projectCreationDenial } from './project-quota';
import { normalizeString } from './serializers';
import {
  SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE,
  isRepositoryProjectAction,
  sessionRepositoryAccessHint,
  sessionWorkspaceRepositoryVerdict,
} from './session-workspace-access';
import type { SessionRepositoryVerdict, ViewedProject } from './session-repository-access';

export async function resolveProjectAccount(c: Context<AppEnv>, body?: Record<string, unknown>) {
  const userId = c.get('userId') as string;
  const requested = normalizeString(
    c.req.query('account_id') ??
    c.req.query('accountId') ??
    body?.account_id ??
    body?.accountId,
  );
  // A workspace-bound key with no account named acts in its own workspace's
  // account (the fence's `reach: 'credential'`), never the person's first one.
  const bound = c.get('tokenProjectId') ? (c.get('accountId') as string | undefined) : undefined;
  // A service account acts in the account its credential belongs to, never another.
  const serviceAccountOf = c.get('authType') === 'service_account' ? (c.get('accountId') ?? '') : null;
  const scope = await resolveRequestedProjectAccount(userId, requested ?? bound ?? null, serviceAccountOf);
  c.set('accountId', scope.accountId);
  return scope;
}

/**
 * Assert a SPECIFIC project capability (a leaf action like project.gitops.push)
 * for the current request. 403s on denial.
 *
 * The acting credential no longer has to be threaded by hand: it is part of the
 * `Actor` that `middleware/auth.ts` built, so the agent-grant fold and the token
 * project-scope check cannot be skipped by forgetting an argument. `userId` is
 * kept in the signature (194 call sites pass it) but is only used to assert that
 * the caller and the request agree.
 */
export async function assertProjectCapability(
  c: Context,
  userId: string,
  accountId: string,
  projectId: string,
  action: string,
  // Optional per-OBJECT narrowing: when supplied, the verdict is additionally
  // intersected with the object grants for this specific agent/skill. No
  // trigger grant was ever writable (iam/resource-grants.ts), so a trigger is
  // never narrowed: its agent's run grant decides.
  resource?: { type: 'agent' | 'skill'; id: string },
  // The config paths the request reads or writes (`project.file.read` only): see {@link ConfigRequestPaths}.
  configPaths?: ConfigRequestPaths,
  // A repository action that reads only the config volume (a session's own held change, A4.6): see {@link ConfigVolumeRequest}.
  configVolume?: ConfigVolumeRequest,
): Promise<void> {
  if (isRepositoryProjectAction(action)) {
    await assertAgentSessionWorkspaceAllowsRepository(c, accountId, projectId, undefined, configVolume);
  }
  // A4.9 (iam/kortix-rules.ts `SESSION_OWN_HELD_READ_OPERATIONS`): in view mode a session reads its own held config
  // changes, which the route then serves alone, without `project.gitops.read`. Only when the gate above let the
  // request through as that read (`sessionReadsConfigOnly`); no statement.
  if (configVolume && action === PROJECT_ACTIONS.PROJECT_GITOPS_READ && SESSION_OWN_HELD_READ_OPERATIONS.size > 0 && sessionReadsConfigOnly(c)) return;
  const actor = await actorOf(c, accountId);
  const obj = { type: 'project' as const, id: projectId, ...(resource ? { resource } : {}) };
  if (configPaths && action === 'project.file.read') {
    await configReadVerdict(actor, projectId, configPaths);
    return;
  }
  await assertAuthorized(actor, action, obj);
}

/**
 * The read gate of a config content route (Drive-style Access Plan S4,
 * A2.11): `project.file.read`, or with `path_access` on the caller's level
 * on `request` ({@link ConfigRequestPaths}). An agent session first needs
 * its repository access (403 `session_repository_access_denied`). Answers
 * `fileRead: false` when only the level opened the gate: the route's read
 * scope then filters every path by level (`fileRead` of
 * projects/lib/project-resources.ts `ResourceAccessContext`). Throws the
 * read's 403 otherwise. Flag off: the queries and the answers of
 * `assertProjectCapability` with `project.file.read`.
 */
export async function assertConfigRead(
  c: Context,
  accountId: string,
  projectId: string,
  request: ConfigRequestPaths,
  // A config request at the config volume head: in view mode an agent session's level decides it ({@link ConfigVolumeRequest}).
  configVolume?: ConfigVolumeRequest,
): Promise<{ fileRead: boolean }> {
  await assertAgentSessionWorkspaceAllowsRepository(c, accountId, projectId, undefined, configVolume);
  return configReadVerdict(await actorOf(c, accountId), projectId, request);
}

async function configReadVerdict(actor: Actor, projectId: string, request: ConfigRequestPaths): Promise<{ fileRead: boolean }> {
  const action = 'project.file.read';
  // `assertAuthorized`, keeping the verdict's reason: only a role that lacks the read may take the level for it.
  const verdict = await authorize(actor, action, { type: 'project', id: projectId });
  if (verdict.allowed) return { fileRead: true };
  if (verdict.reason === 'project_role_insufficient' && (await configLevelReads(actor, projectId, request))) return { fileRead: false };
  // AD82: a file the caller sees by name ("Can list") answers with the access request to send. Only a read at the
  // config volume head, or a write: a level opens nothing at a git ref or an older version, so no request would.
  if (verdict.reason === 'project_role_insufficient' && !request.under && request.paths.length === 1 && (!request.readAtHead || (await request.readAtHead())))
    await refuseConfigListed(actor, projectId, request.row, request.paths[0]!);
  throw buildDenialError(action, verdict.reason);
}

/**
 * Decision AD82: refuse a read of config path `configPath` (a repository
 * path) with 403 `list_only` and the access request to send, when the
 * caller sees the path by name only: stored general access is on, a "Can
 * list" row reaches the caller there (iam/path-access.ts `listedTreePath`),
 * a config listing shows the path (a level opens it, `levelOpensPath`, so
 * never workspace content or a file no config path names: the Files tree's
 * own test, projects/config-tree.ts `configTreeListed`), the read scope does not hide it (AD45: its agent or
 * skill, wherever the config declares it), and the head holds a file there.
 * Returns otherwise:
 * the caller answers as before (404 or its own refusal), so a hidden name
 * and a free name answer alike. The
 * request names the path whose access decides it (`levelTreeOf`) at read,
 * on the project's Drive, as `PUT /v1/drives/{driveId}/access` takes it.
 */
export async function refuseConfigListed(actor: Actor, projectId: string, row: ConfigRequestPaths['row'], requested: string): Promise<void> {
  const { generalAccessOn, levelTreeOf, listedTreePath, loadConfigPrincipal, skillIdsOfTree, treePath, CONFIG_TREE } = await import('../../iam/path-access');
  if (!generalAccessOn(row.metadata)) return;
  // One spelling for every test below (`skills/x/./SKILL.md` is `skills/x/SKILL.md`), as the stores read it.
  const configPath = canonicalTreePath(requested);
  const root = row.manifestPath ?? MANIFEST_FILENAME;
  const facts = await loadConfigPrincipal(actor, projectId, { general: true });
  const tree = treePath(configPath, root);
  if (!listedTreePath(tree, { ...facts, root })) return;
  const at = levelTreeOf(tree, root);
  const { objectRuleFor } = await import('../../iam/authorize');
  const [agents, skills] = await Promise.all([objectRuleFor(actor, projectId, 'agent'), objectRuleFor(actor, projectId, 'skill')]);
  if (at.startsWith(`${CONFIG_TREE.agents}/`) && !agents.usable(at.slice(CONFIG_TREE.agents.length + 1).replace(/\.ya?ml$/i, ''))) return;
  if (skillIdsOfTree(at).some((slug) => !skills.usable(slug))) return;
  // AD45: a file the read scope hides wherever the config declares it (an agent's prompt, a skill folder outside `skills/`).
  const project = 'accountId' in row ? row : await loadProjectRow(projectId);
  if (!project) return;
  // A file of the volume no config level opens (`docs/open.md`): no listing shows it, so it answers as a free name.
  const [{ levelOpensPath }, { levelReadRules }] = await Promise.all([import('../config-source/config-paths'), import('./config-volume-head')]);
  if (!levelOpensPath(configPath, await levelReadRules(project))) return;
  const { scopeHidesAtHead } = await import('./project-resources');
  if (await scopeHidesAtHead({ actor, projectId, row: project }, configPath)) return;
  // A name the head holds no file at answers as before: a free name and a hidden one answer alike (AD45).
  const [{ servedConfigVolume }, { configFileExistsAt }] = await Promise.all([import('./config-volume-files'), import('../config-volume')]);
  const cv = await servedConfigVolume(project);
  if (!cv?.head || !(await configFileExistsAt(cv, configPath, cv.head))) return;
  const { ensureProjectDrive } = await import('../../drives/service');
  const drive = await ensureProjectDrive(actor.accountId, projectId);
  const { requestAccessFields } = await import('../../iam/request-access');
  const ask = requestAccessFields('folder', `${drive.driveId}:${at}`, 'read');
  const message = `You can see ${at} in the list but not open it. Ask for access: ${ask.ask}`;
  throw new HTTPException(403, { message, res: new Response(JSON.stringify({ error: message, code: 'list_only', ...ask }), { status: 403, headers: { 'content-type': 'application/json' } }) });
}

/**
 * The config paths one request reads (the path read, or with `under` the
 * folder it lists) or writes (every path it changes), for the
 * `project.file.read` gate of the config routes (Drive-style Access Plan S4,
 * A2.11). With `path_access` on, the caller's level satisfies the gate for
 * that request (iam/path-access.ts `configLevelReads`): the role rule (read
 * in `/Config/agents`; `/Config/skills` and `/Config` read only with `project.file.read`)
 * and the config grants that reach the caller. A person whose role lacks
 * `project.file.read` (the built-in member) reads `/Config/agents`, and reads and
 * saves where a grant opens the config. The scope and the write path still
 * decide each path after the gate, and a read the level opened filters every
 * path by level (`fileRead: false`). With the flag off (read from `row`, no
 * query), or for a request that names no path, the gate answers as before.
 * Only a person counts, and a session that acts as its person (My Kortix,
 * AD85) at the person's rule and general access: it never reaches its
 * person's grants (AD12), and an agent keeps its own read right. Only where IAM refused for the role
 * (`project_role_insufficient`), and only for a credential with no key scope
 * (a browser login, an unscoped PAT): a workspace key whose scope leaves the
 * read out, or any other refusal, answers as before.
 */
export interface ConfigRequestPaths {
  row: ConfigStoreProject & { metadata: unknown; manifestPath: string | null };
  /** The files read or written; with `under`, the folders listed (`''`: the whole config). */
  paths: readonly string[];
  /**
   * A listing, an archive, a search or the config versions: the level must
   * read some path in each folder of `paths` (`gateReadsUnder`), and the
   * route's read scope filters every path it answers by level.
   */
  under?: boolean;
  /**
   * A read (a file, a listing, an archive, a search, the config versions):
   * whether the config volume head serves it. The level opens a read only
   * there, and a file read only for the paths a level opens
   * (`levelOpensPath`: a config path of the served manifest, the config
   * write path's own test): never a git ref, never an older version, never
   * a file outside the config, a file the manifest does not name included. The config versions ask only that the volume has a head:
   * their scope then hides, at each version, every path at level none.
   * Absent for a write, which the config store checks itself (check 1 of
   * apply-change.ts).
   */
  readAtHead?: () => Promise<boolean>;
}

/**
 * Whether the level of `actor` reads `request` ({@link ConfigRequestPaths}).
 * Asked only after IAM refused `project.file.read`. False with no query when
 * `path_access` is off or a path is no config path (workspace content,
 * `memory/` and `apps/`, is in `/Project`).
 */
async function configLevelReads(actor: Actor, projectId: string, request: ConfigRequestPaths): Promise<boolean> {
  if (request.paths.length === 0) return false;
  const { resolveFeatureFlag } = await import('../../feature-flags/registry');
  if (!resolveFeatureFlag(request.row.metadata, 'path_access')) return false;
  const [{ isContentPath }, { configRelativePath }, { configLevelReads: levelReads, generalAccessOn }] = await Promise.all([
    import('../config-source/config-paths'),
    import('../../shared/config-folders'),
    import('../../iam/path-access'),
  ]);
  const named = (path: string) => (request.under && path === '') || configRelativePath(path) !== null;
  const oneTree = resolveFeatureFlag(request.row.metadata, 'config_one_tree');
  if (request.paths.some((path) => !named(path) || isContentPath(path, { oneTree }))) return false;
  const root = request.row.manifestPath ?? MANIFEST_FILENAME;
  // Stored general access (A2.12): the person's general rows stand for the rule (the row, no query).
  const general = generalAccessOn(request.row.metadata);
  if (!(await levelReads(actor, projectId, root, { paths: request.paths, ...(request.under ? { under: true } : {}), ...(general ? { general } : {}) }))) return false;
  if (!request.readAtHead) return true;
  // A file read: only paths a level opens (`levelOpensPath`: a config path of the served manifest, never a file that is
  // no config path, `docs/open.md`). Any read: only at its volume head (no volume head: git serves it).
  if (!request.under) {
    const [{ levelReadRules }, { levelOpensPath }] = await Promise.all([import('./config-volume-head'), import('../config-source/config-paths')]);
    const rules = await levelReadRules(request.row);
    if (request.paths.some((path) => !levelOpensPath(path, rules))) return false;
  }
  return request.readAtHead();
}

/**
 * Non-throwing sibling of assertProjectCapability: returns WHETHER the leaf is
 * allowed for the current request (threading the acting token so the agent-grant
 * fold fires), instead of 403-ing. For response-level filtering where a coarse
 * gate already passed but individual sections must be hidden per-capability —
 * e.g. GET /detail returns the project shell to any member but omits the file
 * list / a config sub-section the caller can't read, rather than denying the
 * whole bundle (which would lock a plain `member`, who lacks file.read, out of
 * the workspace entirely).
 */
export async function projectCapabilityAllowed(
  c: Context,
  userId: string,
  accountId: string,
  projectId: string,
  action: string,
  configVolume?: ConfigVolumeRequest,
): Promise<boolean> {
  if (
    isRepositoryProjectAction(action) &&
    !(await agentSessionWorkspaceAllowsRepository(c, accountId, projectId, undefined, configVolume))
  ) {
    return false;
  }
  const verdict = await authorize(await actorOf(c, accountId), action, { type: 'project', id: projectId });
  return verdict.allowed;
}

function agentSessionIdFromRequest(c: Context): string | null {
  if (c.get('authType') !== 'pat') return null;
  const sessionId = c.get('sessionId');
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

/**
 * The project row `loadProjectForUser` read for this request. A repository
 * gate decides a session's stored access against view mode from it (M1),
 * with no read: `assertProjectCapability` and `projectCapabilityAllowed`
 * take no row, and their callers hold the one this request loaded.
 */
// replica-local: one entry per request, keyed by its context; released with it.
const requestProjectRows = new WeakMap<Context, ViewedProject>();

/** The project row of the request for `projectId`: `project` when the caller passed it, else the one `loadProjectForUser` read. */
function requestProjectRow(c: Context, projectId: string, project?: ViewedProject): ViewedProject | undefined {
  const row = project ?? requestProjectRows.get(c);
  return row?.projectId === projectId ? row : undefined;
}

/**
 * Whether a request reads or writes only config files at the config volume
 * head, through a route that decides each path by the caller's level: the
 * config versions' writes, a config file or a config folder read at the head,
 * the Files config tree. M1 makes git admin-only, not the config: in view
 * mode an agent session's repository gate does not refuse such a request,
 * and the session's level decides it (AD2, A7.x, Q5: write saves, read
 * suggests, none answers 404). Asked only when view mode refused the session
 * in this request (`viewMode`), so it adds no read to any other. Every other
 * request (git, workspace content, an older version) keeps the refusal.
 */
export type ConfigVolumeRequest = () => Promise<boolean>;

/** {@link ConfigVolumeRequest} of a route that serves only the config volume head (it answers 409 `config_volume_off` without one). */
export const CONFIG_VOLUME_ROUTE: ConfigVolumeRequest = async () => true;

/**
 * The caller of the config tree (projects/config-tree.ts `loadConfigTree`):
 * IAM's answers as the raw config routes ask them. An agent session's
 * repository gate runs for the repository actions. The tree serves only the
 * config volume head, at the caller's level: in view mode the gate does not
 * refuse a session (M1 is git only; {@link ConfigVolumeRequest}).
 */
export function configTreeCallerOf(c: Context, row: { accountId: string; projectId: string; metadata: unknown }, actor: Actor, userId: string): ConfigTreeCaller {
  const may = (action: string) => projectCapabilityAllowed(c, userId, row.accountId, row.projectId, action, CONFIG_VOLUME_ROUTE);
  return {
    actor,
    fileRead: () => may(PROJECT_ACTIONS.PROJECT_FILE_READ),
    may,
    repository: () => agentSessionWorkspaceAllowsRepository(c, row.accountId, row.projectId, row, CONFIG_VOLUME_ROUTE),
  };
}

/**
 * The requests whose agent session the repository gate let through for the config alone ({@link ConfigVolumeRequest}:
 * view mode refused it). Workspace content on the config volume (`memory/`, `apps/<name>/`) is the repository's, so
 * such a request is served none of it at any level ({@link sessionReadsConfigOnly}).
 */
// replica-local: one entry per request, keyed by its context; released with it.
const configOnlyRequests = new WeakSet<Context>();

/**
 * Whether this request's agent session reads and writes the config alone: view mode refused it the repository, and
 * the gate let it through for the config volume (M1). A config version route then leaves out every workspace content
 * path (`isWorkspaceContent`): its name, hash and patch, and a write that would touch one. False for any other caller.
 */
export function sessionReadsConfigOnly(c: Context): boolean {
  return configOnlyRequests.has(c);
}

/** The session of a request that {@link sessionReadsConfigOnly}; null for any other request. */
export function configOnlySessionId(c: Context): string | null {
  return configOnlyRequests.has(c) ? agentSessionIdFromRequest(c) : null;
}

/** Whether `verdict` lets the request through: repository access, or in view mode a {@link ConfigVolumeRequest}. */
async function sessionGatePasses(c: Context, verdict: SessionRepositoryVerdict, configVolume?: ConfigVolumeRequest): Promise<boolean> {
  if (verdict.access) return true;
  if (!verdict.viewMode || !configVolume || !(await configVolume())) return false;
  configOnlyRequests.add(c);
  return true;
}

/** `project`: the project row the route read ({@link requestProjectRow}); without one the gate reads it for a stored grant. */
export async function agentSessionWorkspaceAllowsRepository(
  c: Context,
  accountId: string,
  projectId: string,
  project?: ViewedProject,
  configVolume?: ConfigVolumeRequest,
): Promise<boolean> {
  const sessionId = agentSessionIdFromRequest(c);
  if (!sessionId) return true;
  return sessionGatePasses(c, await sessionWorkspaceRepositoryVerdict({ sessionId, accountId, projectId, project: requestProjectRow(c, projectId, project) }), configVolume);
}

export const SESSION_REPOSITORY_ACCESS_DENIED = 'session_repository_access_denied';

/**
 * `project`: the project row the route read ({@link requestProjectRow}); without one the gate reads it for a stored
 * grant. `configVolume`: see {@link ConfigVolumeRequest}.
 */
export async function assertAgentSessionWorkspaceAllowsRepository(
  c: Context,
  accountId: string,
  projectId: string,
  project?: ViewedProject,
  configVolume?: ConfigVolumeRequest,
): Promise<void> {
  const sessionId = agentSessionIdFromRequest(c);
  if (!sessionId) return;
  const verdict = await sessionWorkspaceRepositoryVerdict({ sessionId, accountId, projectId, project: requestProjectRow(c, projectId, project) });
  if (await sessionGatePasses(c, verdict, configVolume)) return;
  // Typed: the CLI keys its remedy on the code. The check above already asked
  // the current kortix.yaml again, so `hint` names the grant that is missing;
  // in view mode it says git is admin-only (M1), which no grant changes.
  const message = SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE;
  throw new HTTPException(403, {
    message,
    res: new Response(
      JSON.stringify({
        error: true,
        message,
        hint: sessionRepositoryAccessHint(verdict.byView),
        status: 403,
        code: SESSION_REPOSITORY_ACCESS_DENIED,
        // The CLI keys its remedy on it: no grant fixes a view-mode refusal.
        ...(verdict.byView ? { reason: 'git_needs_manage' } : {}),
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    ),
  });
}

export async function loadProjectForUser(c: Context<AppEnv>, projectId: string, action: ProjectAccessAction) {
  const userId = c.get('userId') as string;
  const row = await loadProjectRow(projectId, c);
  if (!row) return null;
  requestProjectRows.set(c, row);

  // ONE structured principal for the whole request, built from the credential
  // that authenticated it. Rebuilt here only when the project's account differs
  // from the one auth resolved (the dashboard case).
  const actor = await actorOf(c, row.accountId);
  const access = await authorizeProjectAccess({
    userId,
    projectId,
    row,
    action,
    actor,
    // A service account has NO account_members row: the gate skips the human
    // membership hard-gate for it.
    isServiceAccount: c.get('authType') === 'service_account',
  });
  c.set('accountId', row.accountId);

  return access;
}

// Refuse one more project in the account: 409 `workspace_has_project` when the
// account already holds its one active project (Workspaces 1:1). Returns the
// response to send, or null when the account may create its project
// (`projectCreationDenial`).
export async function enforceProjectQuota(
  c: Context,
  accountId: string,
) {
  const denial = await projectCreationDenial(accountId);
  return denial ? c.json(denial.body, denial.status) : null;
}
