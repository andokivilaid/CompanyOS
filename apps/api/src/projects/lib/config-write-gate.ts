/**
 * The write gates of the config routes (Drive-style Access Plan PR4, design
 * §4): what a route asks before it builds a config change.
 *
 * With `path_access` off, or while git serves the workspace, a gate asserts
 * each write action it asserted before, in the same order, with the same
 * call: the answers and the queries are today's.
 *
 * With `path_access` on and the config volume serving the workspace, a gate
 * is "level ≥ read on the target", asked first (Drive-style Access Plan
 * A2.11): a person or an agent session whose level reads every target path
 * (`routeReadLevel`, iam/path-access.ts) reaches the save, and the save
 * decides between a save and a suggestion (`decideWrite`). IAM's write
 * actions no longer open the gate for a caller whose level reads a target;
 * they still close it with a refusal no level lifts
 * ({@link LEVEL_DECIDES_REASONS}: a token's own scope, a workspace key bound
 * elsewhere, a closing workspace). A caller who reads no target gets the
 * first refused action's 403, as before, or passes when IAM grants every
 * action. A service account or a bot key never takes the level. The flag is
 * read from the row (no query).
 *
 * A level reads only a path a level opens (`levelOpensPath`, the served
 * manifest's rules), as the Files tree, the raw file routes and history
 * read it: a target that is no config path (`/Config/docs/open.md`) opens
 * the gate only with `project.file.read`. Without it IAM's actions decide,
 * so a member gets the 403 `project_role_insufficient` its read of the
 * same path gets, whatever its config grant, and no suggestion is held.
 */
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { actorOf, type Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import {
  configPathOf,
  configRouteGateActions,
  generalAccessOf,
  generalAccessOn,
  loadConfigPrincipal,
  opensNothing,
  pathLevelAtLeast,
  routeReadLevel,
  treePath,
  type ConfigRouteGate,
} from '../../iam/path-access';
import { levelOpensPath } from '../config-source/config-paths';
import type { AppEnv } from '../../types';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { actsAsPerson, personSuggests } from '../held-changes';
import { assertAgentSessionWorkspaceAllowsRepository, assertProjectCapability } from './access';
import { levelReadRules, servedConfigVolumeHead } from './config-volume-head';
import { isRepositoryProjectAction } from './session-workspace-access';
import type { ProjectRow } from './serializers';

/**
 * The refusals a level may lift: a role that lacks the action, for a person
 * (their project or account role; `no_project_membership`: no system
 * project role, and no custom role holds the action) or an agent session
 * (its grant, the role bound to its service account). Every other refusal (a
 * token's scope, `token_out_of_scope`, the repository gate of a session)
 * stands.
 */
const LEVEL_DECIDES_REASONS: ReadonlySet<unknown> = new Set([
  'project_role_insufficient',
  'no_project_membership',
  'account_role_insufficient',
  'agent_scope_insufficient',
  'agent_ceiling_insufficient',
  'service_account_scope_insufficient',
]);

/** Whether `actor` is a person (a session token or a personal access token) or an agent session: who may suggest. */
export function suggestsByLevel(actor: Actor): boolean {
  const kind = actor.credential.kind;
  if (kind === 'jwt' || kind === 'pat') return true;
  // A bot key names a service account and no session.
  return kind === 'agent_session' && !actor.credential.serviceAccountKey;
}

/**
 * Whether `actor` reads every tree path of `targets` in `row` (`routeReadLevel`), each a path a level opens or the
 * caller holding `project.file.read` ({@link assertConfigWriteGate}). No target: false. `project.file.read` is asked
 * at most once, only when a target needs it; the served manifest's rules only when a target is no config path by its
 * name alone. With stored general access (A2.12, `generalAccessOn`: the row, no query) the content rule decides first
 * (a path no level opens needs `project.file.read`), then a person's general rows stand for the rule.
 */
async function readsEveryTarget(actor: Actor, row: ProjectRow, targets: readonly string[]): Promise<boolean> {
  if (targets.length === 0) return false;
  const projectId = row.projectId;
  const access = await loadConfigPrincipal(actor, projectId, { general: generalAccessOn(row.metadata) });
  const { grants } = access;
  const general = generalAccessOf(access);
  let fileRead: Promise<boolean> | undefined;
  const readsFiles = () => (fileRead ??= authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, { type: 'project', id: projectId }).then((v) => v.allowed));
  // A level reads only a path a level opens: any other target needs `project.file.read`.
  const root = row.manifestPath || 'kortix.yaml';
  const configPaths = targets.map((tree) => configPathOf(tree, root));
  const levelOpensEvery = async (): Promise<boolean> => {
    if (configPaths.every((path) => path !== null && levelOpensPath(path, { manifestPath: row.manifestPath }))) return true;
    if (await readsFiles()) return true;
    const rules = await levelReadRules(row);
    return configPaths.every((path) => path !== null && levelOpensPath(path, rules));
  };
  if (general) return (await levelOpensEvery()) && targets.every((tree) => pathLevelAtLeast(routeReadLevel(tree, false, grants, general), 'read'));
  const needsFiles = targets.some((tree) => !pathLevelAtLeast(routeReadLevel(tree, false, grants), 'read'));
  const files = needsFiles ? await readsFiles() : false;
  if (!targets.every((tree) => pathLevelAtLeast(routeReadLevel(tree, files, grants), 'read'))) return false;
  return levelOpensEvery();
}

/**
 * Assert route gate `gate` of a config write in `loaded`'s workspace (see the
 * header). `targets`: the tree paths the write changes (`/Config/agents/<n>.yaml`,
 * `/Config/skills/<slug>`, `/Config/<path>`); empty or null: no level opens the
 * gate. With `path_access` off, or while git serves the workspace: each
 * action asserted in order, today's queries and answers. Throws the first
 * refused action's 403 unless the level reads every target.
 */
export async function assertConfigWriteGate(
  c: Context<AppEnv>,
  loaded: { userId: string; row: ProjectRow },
  gate: ConfigRouteGate,
  targets: () => Promise<readonly string[] | null> | readonly string[] | null,
): Promise<void> {
  const { row } = loaded;
  const actions = configRouteGateActions(gate);
  if (personSuggests(row) && (await levelOpensGate(c, row, actions, targets))) return;
  for (const action of actions) await assertProjectCapability(c, loaded.userId, row.accountId, row.projectId, action);
}

/**
 * The level-first half of the gate, with `path_access` on: whether the
 * caller's level reads every target while the config volume serves the
 * workspace, and IAM refuses no action of `actions` for a reason a level
 * cannot lift. An agent session first needs its repository access for a
 * repository action (403 `session_repository_access_denied`, as
 * `assertProjectCapability` asks it). False: IAM's actions decide.
 */
async function levelOpensGate(
  c: Context<AppEnv>,
  row: ProjectRow,
  actions: readonly string[],
  targets: () => Promise<readonly string[] | null> | readonly string[] | null,
): Promise<boolean> {
  if ((await servedConfigVolumeHead(row)) === null) return false;
  const actor = await actorOf(c, row.accountId);
  if (!suggestsByLevel(actor)) return false;
  const trees = await targets();
  if (!trees || trees.length === 0) return false;
  if (actions.some(isRepositoryProjectAction)) await assertAgentSessionWorkspaceAllowsRepository(c, row.accountId, row.projectId);
  if (!(await readsEveryTarget(actor, row, trees))) return false;
  for (const action of actions) {
    const verdict = await authorize(actor, action, { type: 'project', id: row.projectId });
    // A refusal no level lifts stands (a token's scope, a closing workspace): the save never sees the write.
    if (!verdict.allowed && !LEVEL_DECIDES_REASONS.has(verdict.reason)) throw buildDenialError(action, verdict.reason);
  }
  return true;
}

/**
 * Whether `actor` is a person whose stored access opens nothing at config path `path`: the save refuses their change of
 * it, whatever the config holds there (`closedPathRefusal`). A route asks it before an answer that tells whether the
 * path exists. An agent session never gets that far: a path closes to an agent only in view mode, where every session is
 * refused the repository first (`assertAgentSessionWorkspaceAllowsRepository`, M1). False with `path_access` off, with no
 * query.
 */
export async function closedToPerson(actor: Actor, row: ProjectRow, path: string): Promise<boolean> {
  if (!resolveFeatureFlag(row.metadata, 'path_access') || !actsAsPerson(actor)) return false;
  const access = await loadConfigPrincipal(actor, row.projectId, { general: generalAccessOn(row.metadata) });
  return opensNothing(path, { ...access, root: row.manifestPath || 'kortix.yaml' });
}

/** The tree path of config path `configPath` in `project` (`treePath`, its root manifest's folder). */
export function configTreeOf(project: Pick<ProjectRow, 'manifestPath'>, configPath: string): string {
  return treePath(configPath, project.manifestPath || 'kortix.yaml');
}
