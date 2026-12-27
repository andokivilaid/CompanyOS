/**
 * Owner decision M1 (Drive-style Access Plan A4.5): with `path_access` on,
 * git is admin-only.
 *
 * In view mode ({@link repositoryAccessDecidedByView}: the flag on, the
 * workspace seeded, its config volume serving it) the workspace repository
 * holds every agent, prompt and config file, so a clone would bypass every
 * view. Clone, fetch, pull and push through the Git proxy, the project
 * snapshot, a raw git token and a collaborator invite need manage at the root
 * (`mayUseWorkspaceGit`, iam/path-access.ts): workspace owners and admins. A
 * session or an agent never gets the repository (its box holds its view, A5).
 * People reach files through Files and `kortix config pull` / `kortix config
 * push`.
 *
 * Outside view mode nothing here runs a query: the flag off and an unseeded
 * workspace keep the rule of today. The operation's own IAM action (a
 * person's `project.gitops.push`, a key's scope, a policy condition) is still
 * asked by the caller: M1 only removes access.
 */
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { authorize, objectRuleFor } from '../../iam/authorize';
import {
  agentOfTree,
  configPrincipalKind,
  configReadWrites,
  configTreeSource,
  generalAccessOn,
  GIT_NEEDS_MANAGE_CODE,
  GIT_NEEDS_MANAGE_MESSAGE,
  levelTreePath,
  loadConfigPrincipal,
  loadRootAccessFacts,
  mayUseWorkspaceGit,
  pathAccessSeedOf,
  pathLevel,
  skillIdsOfTree,
  type ConfigAccessFacts,
} from '../../iam/path-access';
import { agentFilePath } from '../agent-files';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { isWorkspaceContent, levelOpensPath } from '../config-source/config-paths';
import type { HiddenTreePath } from '../change-requests';
import type { ResourceDenier } from './project-resources';
import type { ProjectRow } from './serializers';
import { repositoryAccessDecidedByView, type ViewedProject } from './session-repository-access';

export { GIT_NEEDS_MANAGE_CODE, GIT_NEEDS_MANAGE_MESSAGE };

/**
 * May `actor` use the workspace repository of `project` in view mode? True
 * outside view mode, with no query.
 *
 * The built-in Member role keeps `project.gitops.read` only for workspaces
 * outside view mode (`path_access` off, or on but unseeded), where it reads
 * the repository's history and change requests as today. M1 says members
 * lose it; the role definitions stay unchanged (A4.5, Q6). In view mode this
 * gate refuses a member the repository, and a history read keeps only the
 * files the member may read ({@link viewHistoryHides}).
 */
export async function workspaceGitAllowed(actor: Actor, project: ViewedProject): Promise<boolean> {
  if (!(await repositoryAccessDecidedByView(project))) return true;
  return mayUseWorkspaceGit(await loadRootAccessFacts(actor, project.projectId, project.manifestPath ?? 'kortix.yaml'));
}

/** The `403 git_needs_manage` refusal of a route; Hono renders its JSON body. */
export class GitNeedsManageError extends HTTPException {
  readonly code = GIT_NEEDS_MANAGE_CODE;
  constructor() {
    super(403, {
      message: GIT_NEEDS_MANAGE_MESSAGE,
      res: new Response(JSON.stringify({ error: GIT_NEEDS_MANAGE_MESSAGE, code: GIT_NEEDS_MANAGE_CODE, status: 403 }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    });
  }
}

/** Throws {@link GitNeedsManageError} when {@link workspaceGitAllowed} refuses `actor`. */
export async function assertWorkspaceGitAllowed(actor: Actor, project: ViewedProject): Promise<void> {
  if (!(await workspaceGitAllowed(actor, project))) throw new GitNeedsManageError();
}

/**
 * The files a history read leaves out for `actor` in view mode (M1): the
 * diff of a commit or a config version (`GET /commits/:sha/diff`) and of a
 * change request (`GET /change-requests/:crId/diff`), a commit's files, a
 * path's commit list, a compare's counts and a merge preview's conflicts,
 * which `project.gitops.read` opens. For the same caller and path, a history
 * read names a file exactly where the file reads serve it (A4.1, M1), from
 * the same tests:
 * - only a path a level opens (`levelOpensPath`: a config path of the
 *   served manifest, `levelReadRules`), the test of the Files tree and of
 *   the raw file routes' gate and read scope: a file the manifest does not
 *   name (`docs/open.md`) and workspace content (`memory/`, `apps/<name>/`)
 *   are `/Project`'s, and a config grant does not open them;
 * - the caller's level at read or above (`pathLevel`): its rule with IAM's
 *   real `project.file.read` answer (never an assumed yes) and the config
 *   grants that reach it, with the write actions a read counts
 *   (`configReadWrites`, the Files tree's): none without the read. With
 *   stored general access (A2.12) a person's general rows are the rule
 *   (`personRule`), after the test above.
 * A person who may accept a suggestion (AD17: write on every path it
 * changes) holds that write through a grant, so reads all of it. The
 * route's agent and skill scope still applies on top (`resourceDenierAtRef`).
 *
 * Null, with no query outside view mode: the read is today's. Null also for
 * a caller with `project.file.read` (an owner, an admin, a manager): its
 * rule reads every path, workspace content included.
 *
 * `byName`: also the file of an agent or a skill IAM closes to `actor`, by
 * the name its path takes ({@link closedByName}), unless a config grant
 * opens it: for a record that names agents and skills with no file to scope
 * by (a held change's, {@link viewHeldRecordHides}).
 *
 * `levelOnly`: the reader reads by its level alone, `project.file.read` or
 * not (Drive-style Access Plan A4.6, A4.7): an agent session in view mode
 * (lib/http-project-access.ts `sessionReadsConfigOnly`), whose seeded agent
 * reads by its config grants only, and the writer a sentence may name a
 * file to. IAM's real `project.file.read` answer is its rule's read term;
 * only a path a level opens is read, never workspace content. In view mode
 * only: null outside it, with no query. Every agent principal reads so,
 * `levelOnly` or not (A4.9, {@link AGENTS_READ_HISTORY_BY_LEVEL}): an agent
 * key with no session reads what the agent's session would.
 */
export async function viewHistoryHides(actor: Actor, project: ProjectRow, byName = false, levelOnly = false): Promise<((path: string) => boolean) | null> {
  if (!(await repositoryAccessDecidedByView(project))) return null;
  const may = async (action: string) => (await authorize(actor, action, { type: 'project', id: project.projectId })).allowed;
  const fileRead = await may(PROJECT_ACTIONS.PROJECT_FILE_READ);
  if (fileRead && !levelOnly && !readsHistoryByLevel(actor)) return null;
  // Without `project.file.read` no write action counts, and no query asks one.
  // Loaded on use: the config store modules must not load with the git proxy's modules.
  const { levelReadRules } = await import('./config-volume-head');
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  const [principal, writes, opens, hidden] = await Promise.all([
    // Stored general access (A2.12, the row, no query): a person's general rows stand for the rule, as in the Files tree.
    loadConfigPrincipal(actor, project.projectId, { general: generalAccessOn(project.metadata) }),
    configReadWrites(fileRead, may),
    levelReadRules(project),
    byName ? closedByName(actor, project.projectId, root) : null,
  ]);
  const access: ConfigAccessFacts = {
    ...principal,
    root,
    fileRead,
    seeded: pathAccessSeedOf(project.metadata) !== null,
    ...(resolveFeatureFlag(project.metadata, 'config_one_tree') ? { oneTree: true } : {}),
  };
  return (path) => !levelOpensPath(path, opens) || pathLevel({ config: { writes, hidden, access } }, 'config', path) === 'none';
}

/**
 * Decision A4.9-2 (Drive-style Access Plan task A4.9, gap 2, from PR #14423): in
 * view mode an agent principal reads the history (config versions, change
 * requests, file history) by its agent's level, as its session does, with
 * or without a session: an agent key with `project.file.read` no longer
 * reads every config version. A person, a service account and a session that
 * acts for its person keep the `project.file.read` rule.
 */
export const AGENTS_READ_HISTORY_BY_LEVEL = true;

/** True when `actor` reads the view-mode history by its level alone ({@link AGENTS_READ_HISTORY_BY_LEVEL}): an agent principal. */
function readsHistoryByLevel(actor: Actor): boolean {
  return AGENTS_READ_HISTORY_BY_LEVEL && configPrincipalKind(actor.credential, null) === 'agent';
}

/**
 * The files of an agent or a skill IAM closes to `actor` in `projectId`
 * (`objectRuleFor`, the rule of the agent and skill scope), by the name the
 * path takes: an agent's file or prompt (`/Config/agents/<name>.yaml`), a file of
 * skill folder `/Config/skills/<slug>`. Null when IAM closes none (two IAM answers).
 */
async function closedByName(actor: Actor, projectId: string, root: string): Promise<((path: string) => boolean) | null> {
  const [agent, skill] = await Promise.all([objectRuleFor(actor, projectId, 'agent'), objectRuleFor(actor, projectId, 'skill')]);
  if (agent.everyUsable && skill.everyUsable) return null;
  return (path) => {
    const tree = levelTreePath(path, root);
    const name = agentOfTree(tree);
    if (name !== null) return !agent.usable(name);
    return skillIdsOfTree(tree).some((id) => !skill.usable(id));
  };
}

/**
 * The paths a refusal may name to `actor` while IAM closes an agent or a
 * skill to it and the config does not compile (A4.9): only a path whose name
 * alone says whose file it is: the root manifest, and, while no skill is
 * closed, the file of an agent it may use (`agents/<n>.yaml`; with
 * `path_access` on an agent file declares exactly the agent it is named
 * for). A skill may be declared at any folder (`skills: {review:
 * agents/b/review}`), and so may an agent's prompt file. With the config not
 * compiling no declaration says which, so no other path is named. Null when
 * IAM closes none (two IAM answers): the level decides.
 */
async function namedWhileClosed(actor: Actor, projectId: string, root: string): Promise<((path: string) => boolean) | null> {
  const [agent, skill] = await Promise.all([objectRuleFor(actor, projectId, 'agent'), objectRuleFor(actor, projectId, 'skill')]);
  if (agent.everyUsable && skill.everyUsable) return null;
  return (path) => {
    if (path === root) return true;
    const name = skill.everyUsable ? agentOfTree(levelTreePath(path, root)) : null;
    return name !== null && path === agentFilePath(root, name) && agent.usable(name);
  };
}

/**
 * The paths of `paths` a refusal may name to `actor` when its agent and skill
 * scope cannot be decided (A4.9: a config version that does not compile): in
 * view mode, the ones its level reads ({@link viewHistoryHides}); while IAM
 * closes an agent or a skill to it, only those whose name says they are not
 * a closed one's ({@link namedWhileClosed}). Outside view mode no level
 * decides what it reads, and none is named. Workspace content (`memory/`,
 * `apps/<name>/`) is never named: it is the repository's, not the config's.
 * `levelOnly`: an agent session that reads the config alone, as
 * {@link viewHistoryHides} takes it. Sorted.
 */
export async function namedWhenScopeUndecided(actor: Actor, project: ProjectRow, paths: readonly string[], levelOnly: boolean): Promise<string[]> {
  if (!paths.length || !(await repositoryAccessDecidedByView(project))) return [];
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  const [hides, named] = await Promise.all([viewHistoryHides(actor, project, true, levelOnly), namedWhileClosed(actor, project.projectId, root)]);
  const oneTree = resolveFeatureFlag(project.metadata, 'config_one_tree');
  return [...new Set(paths)].filter((path) => !isWorkspaceContent(path, { oneTree }) && !hides?.(path) && (named?.(path) ?? true)).sort();
}

/**
 * {@link viewHistoryHides} on Files tree paths (`/Config/agents/<name>.yaml`,
 * `/Config/skills/<slug>`, `/Config/<path>`), an agent or a skill IAM closes to
 * `actor` included (`byName`), as the request's diff leaves its file out:
 * what a held change's record (`metadata.held_change`) leaves out for
 * `actor` (projects/change-requests.ts `heldRecordFor`), and the held
 * changes a list filtered by a hidden path names (none). A tree path that
 * maps to no config path is hidden. A reader with `project.file.read` meets
 * the scope of the file routes instead ({@link closedToReader}). Null, with
 * no query outside view mode, and for a caller nothing is closed to (an
 * owner, an admin, a manager): the record is served whole.
 */
export async function viewHeldRecordHides(actor: Actor, project: ProjectRow, levelOnly = false): Promise<HiddenTreePath | null> {
  const byLevel = await viewHistoryHides(actor, project, true, levelOnly);
  const hides = byLevel ?? (await closedToReader(actor, project));
  if (!hides) return null;
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  const hidden = (tree: string) => {
    const path = configTreeSource(tree, root);
    return path === null || hides(path);
  };
  return byLevel ? hidden : Object.assign(hidden, { readsFiles: true as const });
}

/**
 * The config paths closed to a reader who holds `project.file.read`, in view
 * mode: what the file routes hide from them at the head
 * (`resourceDenierAtRef`: the levels, where stored general access leaves a
 * top folder below read), and an agent or a skill IAM closes to them, by
 * name, unless a config grant opens it. Null when nothing is.
 */
async function closedToReader(actor: Actor, project: ProjectRow): Promise<((path: string) => boolean) | null> {
  if (!(await repositoryAccessDecidedByView(project))) return null;
  const { hiddenResourcesForRequest, resourceDenierAtRef } = await import('./project-resources');
  const ctx = { actor, projectId: project.projectId, row: project };
  const [denier, names] = await Promise.all([resourceDenierAtRef(ctx, project.defaultBranch), hiddenResourcesForRequest(ctx)]);
  if (!denier && !names) return null;
  const root = project.manifestPath ?? MANIFEST_FILENAME;
  return (path) => {
    if (denier?.isDenied(path)) return true;
    const tree = levelTreePath(path, root);
    const agent = agentOfTree(tree);
    if (agent !== null) return names?.agentConfig(agent) ?? false;
    return !!names && skillIdsOfTree(tree).some((id) => names.skill(id));
  };
}

/** `denier` with the files of {@link viewHistoryHides} denied too; `denier` itself when `hides` is null. */
export function withViewHides(denier: ResourceDenier | null, hides: ((path: string) => boolean) | null): ResourceDenier | null {
  if (!hides) return denier;
  return {
    isDenied: (path) => hides(path) || (denier?.isDenied(path) ?? false),
    containsDenied: (subtree) => hides(subtree) || (denier?.containsDenied(subtree) ?? false),
    denied: denier?.denied ?? [],
  };
}
