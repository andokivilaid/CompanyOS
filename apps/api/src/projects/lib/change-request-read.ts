/**
 * The one read test for a change request. GET, the diff and the merge
 * preview resolve the request through it, and so does every action on one
 * request: merge, revert, close, reopen, edit and request-changes. An action
 * never reaches, nor answers with, a request its caller may not read. Also
 * the caller's agent and skill scope over a held config change
 * ({@link heldChangeScope}), which its diff and its merge ask.
 *
 * A request reads its two branches, so it is readable only when the caller
 * may open both (`refsVisible`). A session branch is named by its session id;
 * the file, commit and eval routes read a branch of a session the caller may
 * not open as a ref that does not exist, and session create refuses it as a base.
 *
 * With `path_access` on (Drive-style Access Plan AD17), a person's
 * suggestion (held-changes.ts, `held:person`) is read also by the person who
 * merged it, and, while it is open, by every person who may accept it: they
 * meet what it stored as its requirements (`requirementShortfall`: the level
 * each held path needs, each section action) and their agent and skill scope
 * uses every agent and skill whose files it writes. Everyone else gets 404,
 * as for a request that does not exist. Flag off, the read test and its
 * queries are today's.
 *
 * Its own module, not a route file: both change request route files call it,
 * and a route module never imports another route module.
 */
import { changeRequests } from '@kortix/db';
import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { generalAccessOn, loadSuggestionAccepter, requirementShortfall, type SuggestionAccepter, type SuggestionRequirements } from '../../iam/path-access';
import { isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { changeRequestRowsVisible, getCrById } from '../change-requests';
import { actsAsPerson, heldChangeOf, heldHeadRef, isPersonSuggestion, openSuggestionRequirements, PERSON_HELD_HEAD_REF, personSuggests, type HeldScope } from '../held-changes';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { assertProjectCapability, configOnlySessionId, type ConfigVolumeRequest } from './access';
import type { DiffHideAt } from '../git';
import { denierFromConfig, hiddenResourcesForRequest, resourceDenierAtRef, resourceDeniersAtVersions, resourceScopeApplies, type HiddenResources } from './project-resources';
import { projectReadView, type ProjectReadView } from './project-read-view';
import { withViewHides } from './workspace-git-access';

type Loaded = Parameters<typeof projectReadView>[1];
type ChangeRequestRow = typeof changeRequests.$inferSelect;

/**
 * A change request this caller may read: `project.gitops.read`, and for a
 * non-manager only a CR they opened or whose origin session they may open;
 * for every caller, only a CR whose base and head branches they may open.
 * Null answers 404, the same as a CR that does not exist. `configVolume`:
 * a read that view mode lets an agent session make ({@link ownHeldChangeRequest}).
 */
export async function readableCr(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
  crId: string,
  configVolume?: ConfigVolumeRequest,
) {
  const projectId = loaded.row.projectId;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ, undefined, undefined, configVolume);
  const cr = await getCrById(crId, projectId);
  if (!cr) return null;
  const view = await projectReadView(c, loaded);
  if (!(await view.allows({ sessionId: cr.originSessionId, createdBy: cr.createdBy })) && !(await acceptsSuggestion(c, loaded, view, cr))) return null;
  return (await view.refsVisible(cr.baseRef, cr.headRef)) ? cr : null;
}

/**
 * A read of change request `crId` as a {@link ConfigVolumeRequest} (Drive-style
 * Access Plan A4.6, M1): the held config change of the caller's own session
 * (`held:<session_id>`), which lives on the config volume, never in git. In
 * view mode an agent session reads it (GET, the diff) at its level; every
 * other request keeps the repository refusal. Asked only when view mode
 * refused the session: one read of the row.
 */
export function ownHeldChangeRequest(c: Context, loaded: Loaded, crId: string): ConfigVolumeRequest {
  return async () => {
    const sessionId = callerKortixSessionId(c);
    if (!sessionId) return false;
    const cr = await getCrById(crId, loaded.row.projectId);
    return cr?.originSessionId === sessionId && cr.headRef === heldHeadRef(sessionId);
  };
}

/**
 * The same read test over many requests, as SQL (`changeRequestRowsVisible`):
 * what an answer about other requests may name. Undefined: the full view.
 */
export async function changeRequestReadFilter(
  c: Parameters<typeof projectReadView>[0],
  loaded: Parameters<typeof projectReadView>[1],
): Promise<SQL | undefined> {
  return changeRequestVisibleTo(c, loaded, await projectReadView(c, loaded));
}

/**
 * The requests the caller reads, as SQL, under `view` (`changeRequestRowsVisible`):
 * with `path_access` on, a person outside the full view also reads the open
 * suggestions they may accept, and the ones they merged. One query of the
 * project's open suggestions and their stored requirements, and the caller's
 * facts once, never one query per request. Undefined: the full view.
 */
export async function changeRequestVisibleTo(c: Context, loaded: Loaded, view: ProjectReadView): Promise<SQL | undefined> {
  const visible = changeRequestRowsVisible(view);
  // An agent session in view mode reads its own held config changes alone (A4.6, M1): every other request is git's.
  const configOnly = configOnlySessionId(c);
  if (configOnly) return and(visible, eq(changeRequests.headRef, heldHeadRef(configOnly)), eq(changeRequests.originSessionId, configOnly));
  if (!visible || !readsSuggestions(c, loaded, view)) return visible;
  const open = await openSuggestionRequirements(loaded.row.projectId, loaded.userId);
  const accepted: string[] = [];
  for (const [crId, requires] of open) if (await accepts(c, loaded, requires)) accepted.push(crId);
  const mine = eq(changeRequests.mergedBy, loaded.userId);
  const suggestion = and(eq(changeRequests.headRef, PERSON_HELD_HEAD_REF), isNull(changeRequests.originSessionId));
  return or(visible, and(suggestion, accepted.length > 0 ? or(mine, inArray(changeRequests.crId, accepted)) : mine));
}

/**
 * Whether the AD17 read applies to the caller: `path_access` on (no query), a
 * person (a session token or a PAT no session binds), outside the full view.
 */
function readsSuggestions(c: Context, loaded: Loaded, view: Pick<ProjectReadView, 'full'>): boolean {
  return !view.full && personSuggests(loaded.row) && actsAsPerson(loaded.actor) && !isProjectSessionPrincipal(c);
}

/** The caller's facts for the suggestions they may accept: their {@link SuggestionAccepter} and their agent and skill scope. */
interface Accepting {
  accepter: SuggestionAccepter;
  /** Null: the scope does not apply to the caller (`hiddenResourcesForRequest`). */
  hidden: HiddenResources | null;
}

// replica-local: one entry per request, keyed by its context; released with it.
const accepting = new WeakMap<Context, Promise<Accepting>>();

/** The caller's {@link Accepting}, loaded once per request: their config grants, and their read scope of agents and skills (IAM's object rules, opened by config grants; no config read). */
function acceptingOf(c: Context, loaded: Loaded): Promise<Accepting> {
  let facts = accepting.get(c);
  if (!facts) {
    facts = (async () => ({
      accepter: await loadSuggestionAccepter(loaded.actor, loaded.row.projectId, { general: generalAccessOn(loaded.row.metadata) }),
      // PR5's read scope (`path_access` on: a config grant that reaches the caller opens a name IAM closes).
      hidden: await hiddenResourcesForRequest({ actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row }),
    }))();
    accepting.set(c, facts);
  }
  return facts;
}

/**
 * Whether the caller may accept a suggestion that stored `requires` (AD17):
 * their scope uses every agent and skill whose files it writes (`*`: the
 * config could not name them, so only a caller the scope does not apply to),
 * and they meet every requirement ({@link requirementShortfall}).
 */
async function accepts(c: Context, loaded: Loaded, requires: SuggestionRequirements): Promise<boolean> {
  const { accepter, hidden } = await acceptingOf(c, loaded);
  if (hidden) {
    if (requires.agents.some((name) => name === '*' || hidden.agent(name))) return false;
    if (requires.skills.some((slug) => slug === '*' || hidden.skill(slug))) return false;
  }
  return (await requirementShortfall(requires, accepter, loaded.row.manifestPath ?? 'kortix.yaml')) === null;
}

/** Whether the caller reads person suggestion `cr` because they merged it, or may accept it while it is open (AD17). Flag off, or any other request: false, no query. */
async function acceptsSuggestion(c: Context, loaded: Loaded, view: ProjectReadView, cr: ChangeRequestRow): Promise<boolean> {
  if (!isPersonSuggestion(cr) || !readsSuggestions(c, loaded, view)) return false;
  if (cr.mergedBy === loaded.userId) return true;
  const requires = cr.status === 'open' ? heldChangeOf(cr)?.requires : undefined;
  return requires !== undefined && (await accepts(c, loaded, requires));
}

/**
 * The caller's agent and skill scope over a held config change
 * (held-changes.ts): the scope helpers of the file routes and the config
 * version routes, bound to this request. The held-change code decides what
 * the diff leaves out and when the merge answers 404, with one rule for
 * both, so a merge never lands a path its diff hides.
 */
export function heldChangeScope(loaded: Parameters<typeof projectReadView>[1], need: 'read' | 'write' = 'read'): HeldScope {
  // The request's own actor: a service account bearer stays a service account. A merge is a
  // write (`need`): a config grant opens a path the scope hides only at write or above.
  const ctx = { actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row, need };
  return {
    applies: () => resourceScopeApplies(ctx),
    versions: (head, refs, max) => resourceDeniersAtVersions(ctx, head, refs, max),
    config: (declared) => denierFromConfig(declared, ctx),
  };
}

/**
 * What a read of a git change request leaves out for the caller of `loaded`:
 * an agent or skill file outside its scope at the commits read (both ends and
 * their merge base, `resourceDenierAtRef`, the file routes' rule), and in view
 * mode a file below read at its level (`viewHides`, `viewHistoryHides`). The
 * diff and the merge preview ask it, and in view mode every merge and revert
 * refusal that names a path (change-request-merge.ts `ChangeCheckInput.hideAt`).
 */
export function changeRequestHideAt(loaded: Pick<Loaded, 'actor' | 'row'>, viewHides: ((path: string) => boolean) | null): DiffHideAt {
  return async ({ base, head, mergeBase }) =>
    withViewHides(await resourceDenierAtRef({ actor: loaded.actor, projectId: loaded.row.projectId, row: loaded.row }, async () => [base, head, mergeBase]), viewHides);
}
