/**
 * A session's view of its workspace's config in view mode (Drive-style
 * Access Plan A5.1): `path_access` on, the workspace seeded
 * (`path_access_seed`, view-mode.ts), and its config volume serving it.
 *
 * view(session, version) = U ∪ R:
 * - U, the use set: the files the session agent's own compile uses (its
 *   granted skills, its allowed tool modules, local pi packages, the root
 *   `AGENTS.md` / `CLAUDE.md`). What its config names ships whatever the
 *   agent's read level is ({@link VIEW_SHIPS_USE_SET}); what today's
 *   `agent:<name>` selection only reaches from there (a skill text's link,
 *   a tool's import, a one-module package's folder) ships only where R
 *   reads it, never workspace content (`viewUseKeeps`, volume-release.ts,
 *   #14190). A `view:*` session has no agent and no use set.
 * - R, the read set: every file of the version the principal reads at read
 *   or above, by PR5's read rule with IAM's answers:
 *   - an agent (the session's agent; AD12: the person who launched it is no
 *     input) reads its config grants alone. View mode needs the seed, and a
 *     seeded agent takes its grants only (Q5, T10): the seed writes its live
 *     rule (`project.file.read`, its allowed actions) as grants, so IAM's
 *     answers for the agent enter there. IAM closes no agent or skill to an
 *     agent principal. Parity with the raw read routes: where IAM refuses
 *     the agent `project.file.read` (their gate refuses its session every
 *     file), no grant opens a file outside `/Config/agents`
 *     ({@link AGENT_FILES_WITHOUT_FILE_READ}), and the view key holds that
 *     answer.
 *   - the owner of a session in a workspace that declares no agents
 *     (`view:*`) reads by its role rule with IAM's answers, as PR5's read
 *     scope decides a read (`project.file.read` at `/Config/skills` and `/Config`,
 *     no write action), less the files of every agent and skill IAM closes
 *     to them ({@link viewReaderAt}). A session reaches no config grant to
 *     its person (AD12, PR5 `loadConfigPrincipal`). With stored general
 *     access (A2.12, `generalAccessOn`) the owner's rule is their general
 *     access instead (iam/path-access.ts `personRule`): the general rows
 *     that reach them, manage for an owner or admin.
 *   Both read by `configAccessLevel`, the rule of the Files tree and the
 *   read scope: a path takes the level of its level tree path (a skill
 *   beside `config/kortix.yaml` is `/Config/skills`), and a config grant opens no
 *   workspace content ({@link reads}).
 * My Kortix keeps `mykortix`: no file.
 *
 * {@link loadConfigView} reads the facts on every load: a write outside
 * the config version (a config grant, an IAM role, the service account)
 * moves the view at the next load, on every replica (#14190). The grants
 * are one indexed read; IAM answers through the memos the raw read routes
 * use, which an IAM write busts on every replica (iam/cache-invalidation.ts:
 * LISTEN/NOTIFY, its 15 s TTL without the LISTEN). The view's `key` hashes
 * the facts, so two principals with equal facts share one key, and a view
 * key in a release cache key keeps a release of an old view from serving a
 * new one (trap T24). The builder filters once per
 * (version, view key): sessions of one agent share a build, and views with
 * equal files share one archive (one tree id).
 *
 * Not view mode (`path_access` off, the workspace not seeded, or git serves
 * it): nothing here runs. Every caller asks `viewModeOn` first, which reads
 * the project row's metadata with no query.
 */
import { createHash } from 'node:crypto';
import { serviceAccounts, type AgentGrant } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { and, eq } from 'drizzle-orm';
import { grantReaches, type FolderGrant } from '../drives/folders';
import { objectRuleFor, type ObjectRule } from '../iam';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser } from '../iam/actor';
import { agentPrincipalMay, agentPrincipalsMay, authorize, configAudienceOf, loadObjectGrants } from '../iam/authorize';
import {
  CONFIG_TREE,
  configAccessLevel,
  configTreeFolderOf,
  type GeneralAccess,
  generalAccessFor,
  generalAccessOn,
  levelTreePath,
  listConfigGrants,
  listGeneralAccess,
  NO_CONFIG_WRITES,
  pathLevelAtLeast,
  type PathLevel,
} from '../iam/path-access';
import { logger } from '../lib/logger';
import {
  buildResourceDenier,
  declaredResourcesAt,
  grantsByAgent,
  isContentPath,
  loadProjectAgents,
  loadProjectRow,
  rethrowConfigVolumeUnavailable,
  servedConfigVolumeHead,
  skillId,
  VOLUME_VERSION_ID,
  type DeclaredResources,
  type GitBackedProject,
} from '../projects/surface';
import { db } from '../shared/db';
import { errorMessage } from '../shared/error-message';
import { projectsView } from '../workspaces/rows';
import { VIEW_OF_OWNER, type ConfigReleaseVariant } from './release-tree';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { viewModeOn } from './view-mode';

export { VIEW_OF_OWNER };
export { viewModeOn } from './view-mode';

// ─── User decisions (A5 design §8, decided 2026-12-11): one named switch each

/**
 * Decision OQ1 / AD31 (decided 2026-12-11: the recommended answer). An
 * agent's own skills, tools and root `AGENTS.md` (the use set U, as its
 * config names them: `viewUseKeeps`) ship in its view even where its read
 * level is none. Today's `agent:` release ships them, and changing an
 * agent's skill or tool lines already needs manage (AD13). False: the view is R alone (trap T29: a seeded agent without
 * `project.file.read` then loses its own skills).
 */
export const VIEW_SHIPS_USE_SET = true;

/**
 * Decision OQ2 / AD32 (decided 2026-12-11: the recommended answer). The
 * agent of a view-mode session never changes. A request that changes it is
 * refused `409 agent_switch_needs_new_session`
 * ({@link viewAgentSwitchRefusal}): the box holds this agent's view, and the
 * other agent's would need a convergence before the turn (per-agent release
 * work, D1). The sites: `PUT …/sessions/:id/agent` (any change of the stored
 * agent: named to named, named to `default`, `default` to named), the prompt
 * route and every turn start the sandbox proxy forwards (a concrete agent
 * other than the stored one; `default` asks for the session's own). The
 * descriptor route re-points no session, and a session bound to `default`
 * never follows the project default (`viewSessionAgent`, session-agent.ts).
 * False: the switch runs on this box's view (trap T27).
 */
export const AGENT_SWITCH_NEEDS_NEW_SESSION = true;

/** The refusal code of {@link AGENT_SWITCH_NEEDS_NEW_SESSION}. A prompt delivery that gets it fails, never retries. */
export const AGENT_SWITCH_NEEDS_NEW_SESSION_CODE = 'agent_switch_needs_new_session';

// Decision OQ3 / AD33 (a view-mode session clones when its view reads the
// whole config tree and `/Project`) is replaced by owner decision M1
// (Drive-style Access Plan A4.5): in view mode no session gets the
// repository, and git needs manage at the root (projects/lib/workspace-git-access.ts).

/**
 * Decision Q3 (kept 2026-12-11): an agent's box holds the agent files its
 * config grants open (`/Config/agents`: an agent file and the prompts beside it)
 * even when IAM refuses the agent `project.file.read`. The seed opens its own
 * file, and the whole folder only to an agent that may edit agents
 * (`agentSeedLevels`, decision AD56: it replaced AD11's read of every agent's
 * file). A key that may not read files keeps `/Config/agents` the same way
 * (`grantWithinScope`).
 *
 * This is the one allowed exception to raw-route parity of the read set R:
 * the raw read routes refuse such a session these files (their gate asks
 * `project.file.read` first, 403). The use set U ships by its own decision
 * (AD31, {@link VIEW_SHIPS_USE_SET}), and only what the agent's config names
 * (`viewUseKeeps`, volume-release.ts). False: such an agent's view is its
 * use set alone.
 */
export const AGENT_FILES_WITHOUT_FILE_READ = true;

// ─── View mode ─────────────────────────────────────────────────────────────

/** A project as the view reads it: its row's `metadata` decides view mode with no query. */
export interface ViewProject {
  projectId: string;
  manifestPath?: string | null;
  metadata?: unknown;
}

/**
 * The config volume version a view-mode session's view is built from, or
 * null when the workspace is not in view mode (no query) or git serves it
 * (one indexed read). `ref`: a pin (`vc_…`, the version a session was
 * created at) wins over the head.
 */
export async function viewVersion(project: ViewProject, ref?: string | null): Promise<string | null> {
  if (!viewModeOn(project)) return null;
  const head = await servedConfigVolumeHead(project);
  if (!head) return null;
  return ref && VOLUME_VERSION_ID.test(ref) ? ref : head;
}

// ─── The view ──────────────────────────────────────────────────────────────

/** Whose view: an agent, or the owner of a session in a workspace with no agents. */
export type ViewPrincipal = { kind: 'agent'; agent: string } | { kind: 'owner'; userId: string | null };

/**
 * IAM's answers for a person (the owner of `view:*`): the terms of PR5's
 * read rule. A read asks no write action (`scopeTest`,
 * projects/lib/project-resources.ts).
 */
export interface PersonRule {
  /** `project.file.read`: the read term at `/Config/skills` and `/Config` (`roleRule`). */
  fileRead: boolean;
  /** IAM's agent and skill rules (`objectRuleFor`): the files of a closed one are hidden. */
  agent: ObjectRule;
  skill: ObjectRule;
  /** The object rules as the view key holds them ({@link objectRulePrint}). */
  objects: string;
  /** Stored general access (A2.12): the person's rule, in place of the role rule. Absent: the role rule. */
  general?: GeneralAccess;
}

/** What decides a view. Pure data: {@link viewOf} makes the view of it. */
export interface ConfigViewFacts {
  /** The root manifest path (`kortix.yaml`, or `config/kortix.yaml`). */
  root: string;
  principal: ViewPrincipal;
  /** The config grants that reach an agent (its service account's). Empty for an owner (AD12). */
  grants: readonly FolderGrant[];
  /** IAM's answers for an owner; null for an agent, whose level is its grants alone (T10). */
  person: PersonRule | null;
  /**
   * An agent: IAM's `project.file.read` for it, as the raw read routes ask
   * it of its session (`authorize` step 5a: its list ∩ its ceiling,
   * `agentPrincipalMay`). Null for an owner (`person.fileRead`).
   */
  agentFileRead: boolean | null;
  /**
   * The workspace's `config_one_tree` (One Tree Plan P1): every repository path
   * but `memory/` is in the tree a level opens, app source included. Absent
   * or false: `apps/<slug>/` is content and no view reads it.
   */
  oneTree?: boolean;
}

/** One principal's view of the config. */
export interface ConfigView {
  /** sha256 of the facts ({@link viewKey}): equal keys, equal views. */
  key: string;
  /** `agent:<name>` or `owner:<user id>`. */
  principal: string;
  /**
   * May the principal read config path `path` (repository-relative), by its
   * rule and grants? An owner's `closed` agents and skills hide more at each
   * version: read a version through {@link viewReaderAt}.
   */
  readable: (path: string) => boolean;
  /** IAM closes some agent or skill to the owner; null when it closes none (and for an agent). */
  closed: { agent: ObjectRule; skill: ObjectRule } | null;
}

function principalId(principal: ViewPrincipal): string {
  return principal.kind === 'agent' ? `agent:${principal.agent}` : `owner:${principal.userId ?? ''}`;
}

/**
 * The view key: sha256 of (root, principal, the sorted (path, level) of the
 * grants, the person's rule: file read, object rules; the agent's file read).
 * Stable: the order the grants were read in, and who made them, change
 * nothing.
 */
export function viewKey(facts: ConfigViewFacts): string {
  const grants = [...new Set(facts.grants.map((g) => `${g.path}\0${g.level}`))].sort();
  const person = facts.person ? [facts.person.fileRead, facts.person.objects, ...generalPrint(facts.person.general)] : null;
  return createHash('sha256')
    // `oneTree` joins the key only when on, so every key of a workspace without it stays what it was.
    .update(JSON.stringify([facts.root, principalId(facts.principal), grants, person, facts.agentFileRead, ...(facts.oneTree ? ['one-tree'] : [])]))
    .digest('hex');
}

/** What of a person's general access the view key holds: nothing without it (the key of today), else whether they manage every path and their rows, sorted. */
function generalPrint(general: GeneralAccess | undefined): unknown[] {
  if (!general) return [];
  return [general.ownerOrAdmin, [...new Set(general.rows.map((r) => `${r.path}\0${r.level}`))].sort()];
}

/**
 * The principal's level at config path `path`, before the closed agents and
 * skills, by the rule the Files tree and the read scope use
 * (`configAccessLevel`). It asks a path's level tree path (`levelTreePath`):
 * an agent's prompt (`agents/<n>.md`) takes its agent file's level, and a
 * skill beside a root in a folder (`config/skills/…`, and the top
 * `skills/…` beside it) takes `/Config/skills`'s, never `/Config`'s.
 * - An agent of a seeded workspace: its config grants only (Q5, T10), and
 *   none outside `/Config/agents` where IAM refuses it `project.file.read`, as the
 *   raw read routes refuse its session every file then (parity; Q3 keeps
 *   `/Config/agents`, {@link AGENT_FILES_WITHOUT_FILE_READ}). A view is built for
 *   the agent, never for a key (AD12): no key scope caps it
 *   (`grantWithinScope`), and a session token carries none.
 * - The owner of a `view:*` session: its role rule with IAM's answers (the
 *   `borrowed` kind of a session that acts for its person).
 */
function levelOf(facts: ConfigViewFacts, path: string): PathLevel {
  if (facts.person) {
    const { fileRead, general } = facts.person;
    return configAccessLevel(path, NO_WRITES, { kind: 'borrowed', root: facts.root, grants: facts.grants, fileRead, ...(general ? { general } : {}) });
  }
  // The raw read routes' gate: IAM refuses the agent's session `project.file.read`, so no grant opens a file (Q3: /Config/agents stays).
  if (!facts.agentFileRead && !(AGENT_FILES_WITHOUT_FILE_READ && atAgents(path, facts.root))) return 'none';
  return configAccessLevel(path, NO_WRITES, { kind: 'agent', root: facts.root, grants: facts.grants, seeded: true, keyScopes: null });
}

const NO_WRITES = { writes: NO_CONFIG_WRITES, hidden: null };

/** `path` takes its level in `/Config/agents`: an agent file, or a prompt beside one (`levelTreePath`). */
function atAgents(path: string, root: string): boolean {
  return configTreeFolderOf(levelTreePath(path, root)) === CONFIG_TREE.agents;
}

/**
 * Whether the principal reads `path`: a config path at read or above. A
 * config grant opens config paths only: workspace content (`memory/`,
 * `apps/<slug>/`) is never in a view, as the Files tree and the raw read
 * routes never open it through a grant (it is in `/Project`).
 */
function reads(facts: ConfigViewFacts, path: string): boolean {
  return !isContentPath(path, { oneTree: facts.oneTree }) && pathLevelAtLeast(levelOf(facts, path), 'read');
}

/** The view of `facts`. Pure. */
export function viewOf(facts: ConfigViewFacts): ConfigView {
  const { person } = facts;
  return {
    key: viewKey(facts),
    principal: principalId(facts.principal),
    readable: (path) => reads(facts, path),
    closed: person && !(person.agent.everyUsable && person.skill.everyUsable) ? { agent: person.agent, skill: person.skill } : null,
  };
}

/** A config volume view reads no git: a git read here is a bug. */
const NO_GIT = () => Promise.reject(new Error('a view reads a config volume version only'));

/**
 * The read test of `view` at config volume version `version`. An agent's
 * view, and an owner's whom IAM closes nothing, need no read. Otherwise the
 * version's declared agents and skills are read once (`declaredResourcesAt`,
 * PR5's scope read), and the files of each one IAM closes are hidden, by the
 * rule of PR5's file routes (`buildResourceDenier`): a closed agent's prompt
 * file and agent file (`/Config/agents/<name>.yaml`, declared or not), a closed
 * skill's folder. A version whose resources cannot be read hides every file
 * (fail closed); a config volume outage throws, as every read of a build.
 */
export async function viewReaderAt(
  project: GitBackedProject & { metadata?: unknown },
  view: ConfigView,
  version: string,
): Promise<(path: string) => boolean> {
  const { closed } = view;
  if (!closed) return view.readable;
  let declared: DeclaredResources;
  try {
    declared = await declaredResourcesAt(project, version, NO_GIT);
  } catch (error) {
    rethrowConfigVolumeUnavailable(error);
    logger.warn('[config-views] the declared agents and skills could not be read; the view reads no file', {
      projectId: project.projectId,
      version,
      error: errorMessage(error),
    });
    return () => false;
  }
  const okAgents = new Set((declared.agents ?? []).map((a) => a.name).filter((name) => closed.agent.usable(name)));
  const okSkills = new Set((declared.skills ?? []).map(skillId).filter((id) => closed.skill.usable(id)));
  // No grant and every rule read: `isDenied` is exactly the scope's hidden paths.
  const denier = buildResourceDenier(declared, okAgents, okSkills, {
    access: { kind: 'borrowed', root: project.manifestPath ?? 'kortix.yaml', grants: [], fileRead: true },
    closedAgent: closed.agent.everyUsable ? undefined : (name) => !closed.agent.usable(name),
    need: 'read',
  });
  return denier ? (path) => !denier.isDenied(path) && view.readable(path) : view.readable;
}

// ─── Loading ───────────────────────────────────────────────────────────────

/** The service account of agent `agent` in `projectId`, when one exists (a grant to the agent made it). */
async function agentServiceAccount(projectId: string, agent: string): Promise<string | null> {
  const [row] = await db
    .select({ id: serviceAccounts.serviceAccountId })
    .from(serviceAccounts)
    .where(and(eq(serviceAccounts.projectId, projectId), eq(serviceAccounts.agentName, agent)))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The config grants of `projectId` that reach the agent of service account
 * `agentId` (`drives/service.ts` `agentServiceAccountId`). One indexed read
 * of the project's config grants.
 */
async function agentGrants(projectId: string, agentId: string | null): Promise<FolderGrant[]> {
  if (agentId === null) return [];
  const grants = await listConfigGrants(projectId);
  return grants.filter((g) => grantReaches(g, { agentId }));
}

/** An id no agent or skill has: what an object rule answers for an id no grant row names. */
const UNNAMED_OBJECT = '\0';

/**
 * What of an object rule the view key holds: `*` when every object is
 * usable; else the answer for an unnamed id, and for each id a grant row
 * names, sorted. An object no grant row names takes the unnamed answer
 * (`grantRuleAllows`), but for the fixed ids IAM opens to every member.
 */
export function objectRulePrint(rule: ObjectRule, named: Iterable<string>): string {
  if (rule.everyUsable) return '*';
  const ids = [...new Set(named)].sort().map((id) => `${id}${rule.usable(id) ? '+' : '-'}`);
  return [rule.usable(UNNAMED_OBJECT) ? '+' : '-', ...ids].join(',');
}

const NO_OBJECT: ObjectRule = { usable: () => false, everyUsable: false };
/** A view with no person behind it (no owner, no project): reads nothing. */
const NO_PERSON: PersonRule = { fileRead: false, agent: NO_OBJECT, skill: NO_OBJECT, objects: '-|-' };

/**
 * IAM's answers for person `userId` in `projectId`: `project.file.read`, the
 * agent and skill rules. Asked of the person's
 * role, as `launcherMayReadRepository` asks it (projects/lib/launcher-repository-access.ts):
 * no request stands behind a session's view, so the account-MFA gate is
 * not the question. `general` (stored general access is on, A2.12): also
 * their general access, the general rows that reach them
 * (`configAudienceOf`, one read of the rows).
 */
async function personRule(projectId: string, userId: string | null, general = false): Promise<PersonRule> {
  if (!userId) return NO_PERSON;
  const [row] = await db.select({ accountId: projectsView.accountId }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return NO_PERSON;
  const actor = actorForUser(userId, row.accountId, { mfaAal: 'aal2' });
  const target = { type: 'project' as const, id: projectId };
  const [fileRead, agent, skill, stored] = await Promise.all([
    authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, target),
    objectRuleFor(actor, projectId, 'agent'),
    objectRuleFor(actor, projectId, 'skill'),
    general ? personGeneralAccess(actor, projectId) : undefined,
  ]);
  const print = async (rule: ObjectRule, type: 'agent' | 'skill') => objectRulePrint(rule, rule.everyUsable ? [] : (await loadObjectGrants(projectId, type)).keys());
  return {
    fileRead: fileRead.allowed,
    agent,
    skill,
    objects: `${await print(agent, 'agent')}|${await print(skill, 'skill')}`,
    ...(stored ? { general: stored } : {}),
  };
}

/** The general access of the person `actor` acts as (A2.12): the rows that reach them, manage for an owner or admin. */
async function personGeneralAccess(actor: ReturnType<typeof actorForUser>, projectId: string): Promise<GeneralAccess> {
  const [rows, audience] = await Promise.all([listGeneralAccess(projectId), configAudienceOf(actor, projectId)]);
  return generalAccessFor(audience, rows);
}

/**
 * IAM's `project.file.read` for agent `agent`: what the raw read routes'
 * gate asks of its session (`authorize` step 5a, the launcher no input) and
 * what the `/Project` mount follows. Asked as the seed asks it
 * (projects/path-access-seed.ts `agentSeedLevelsOf`): the agent's grant from
 * the manifest, as the session token's is minted (`resolveAgentGrant`), and
 * its service account. A config volume outage throws (the build's 503); an
 * agent the manifest does not grant, or a roster that does not read, reads
 * no file (fail closed).
 */
export async function agentMayReadFiles(projectId: string, agent: string, serviceAccountId: string | null): Promise<boolean> {
  const row = await loadProjectRow(projectId);
  if (!row) return false;
  let grant: AgentGrant | undefined;
  try {
    grant = grantsByAgent(await loadProjectAgents(row, { rethrowReadErrors: true })).get(agent);
  } catch (error) {
    rethrowConfigVolumeUnavailable(error);
    logger.warn('[config-views] the agents could not be read; the agent reads no file', { projectId, agent, error: errorMessage(error) });
    return false;
  }
  if (!grant) return false;
  return grantReadsFiles(row.accountId, projectId, serviceAccountId, grant);
}

/** IAM's `project.file.read` in an agent's answer (the one ask both readers make). */
const readsFiles = (may: (action: string) => boolean): boolean => may(PROJECT_ACTIONS.PROJECT_FILE_READ);

/** {@link readsFiles} for an agent's grant from the manifest and its service account. */
async function grantReadsFiles(accountId: string, projectId: string, serviceAccountId: string | null, grant: AgentGrant): Promise<boolean> {
  return readsFiles(await agentPrincipalMay({ accountId, projectId, serviceAccountId, grant }));
}

/**
 * Decision AD83: what each agent of `wanted` reads on its own, as a session
 * of it would with no person behind it, for a person who may use it. One
 * read of the agents (kept per manifest commit). An agent absent from the
 * answer reads nothing: it is off in its file, or the manifest does not
 * declare it, so it has no session and nothing passes through it, its own
 * file included. Else (each asked only when wanted):
 * - `shared`: its rules (its list, its rule set, the workspace's rules) run
 *   `files.content.get` with no one to approve (iam/agent-rules-ahead.ts:
 *   Ask and Block both read nothing). Without it, no config path shared with
 *   it passes on, in `/Config/agents` too.
 * - `files`: that, and IAM's `project.file.read` for it, as
 *   {@link agentMayReadFiles} asks it: it reads config files outside
 *   `/Config/agents`.
 * A config volume outage throws (the build's 503); agents that cannot be
 * read read nothing (fail closed).
 */
export async function agentsOwnReads(
  projectId: string,
  wanted: ReadonlyArray<{ agent: string; serviceAccountId: string; shared: boolean; files: boolean }>,
): Promise<Map<string, { shared: boolean; files: boolean }>> {
  const out = new Map<string, { shared: boolean; files: boolean }>();
  if (wanted.length === 0) return out;
  const row = await loadProjectRow(projectId);
  if (!row) return out;
  let loaded: Awaited<ReturnType<typeof loadProjectAgents>>;
  try {
    loaded = await loadProjectAgents(row, { rethrowReadErrors: true, memoByCommit: true });
  } catch (error) {
    rethrowConfigVolumeUnavailable(error);
    logger.warn('[config-views] the agents could not be read; nothing is read through an agent', { projectId, error: errorMessage(error) });
    return out;
  }
  const grants = grantsByAgent(loaded);
  const on = new Set(loaded.specs.filter((s) => s.enabled).map((s) => s.name));
  const { CONFIG_FILE_READ, agentOperationsRunAhead } = await import('../iam/agent-rules-ahead');
  const asked = wanted.flatMap((want) => {
    const grant = grants.get(want.agent);
    if (!grant || !on.has(want.agent)) return [];
    if (!want.shared) {
      out.set(want.agent, { shared: false, files: false });
      return [];
    }
    return [{ ...want, grant }];
  });
  // The rules of every asked agent in one read (never three statements per agent), and IAM's file read
  // of the agents asked for files beside it, from one read of their activations (never two per agent).
  const reading = asked.filter(({ files }) => files);
  const [runs, mays] = await Promise.all([
    agentOperationsRunAhead({ projectId, agents: asked.map(({ agent, grant }) => ({ agentName: agent, grant })), operation: CONFIG_FILE_READ }),
    agentPrincipalsMay({ accountId: row.accountId, projectId, agents: reading.map(({ serviceAccountId, grant }) => ({ serviceAccountId, grant })) }),
  ]);
  const reads = new Map(reading.map(({ agent }, i) => [agent, readsFiles(mays[i]!)]));
  asked.forEach(({ agent }, i) => out.set(agent, { shared: runs[i]!, files: runs[i]! && reads.get(agent) === true }));
  return out;
}

/**
 * What decides one principal's view, read now:
 * - an agent: its config grants, and IAM's `project.file.read` for it
 *   ({@link agentMayReadFiles}). A seeded agent's level is its grants only
 *   (Q5); the file read caps them as the raw read routes cap its session.
 * - an owner: IAM's answers for the person ({@link personRule}).
 */
async function loadViewFacts(projectId: string, principal: ViewPrincipal, general = false): Promise<Pick<ConfigViewFacts, 'grants' | 'person' | 'agentFileRead'>> {
  if (principal.kind === 'owner') return { grants: [], person: await personRule(projectId, principal.userId, general), agentFileRead: null };
  const serviceAccountId = await agentServiceAccount(projectId, principal.agent);
  const [grants, agentFileRead] = await Promise.all([agentGrants(projectId, serviceAccountId), agentMayReadFiles(projectId, principal.agent, serviceAccountId)]);
  return { grants, person: null, agentFileRead };
}

/** The principal of a view variant; null for any other variant. */
export function viewPrincipalOf(variant: ConfigReleaseVariant, owner: string | null): ViewPrincipal | null {
  if (!variant.startsWith('view:')) return null;
  return variant === VIEW_OF_OWNER ? { kind: 'owner', userId: owner } : { kind: 'agent', agent: variant.slice('view:'.length) };
}

/**
 * The view of the principal of `variant` (a `view:` variant; `owner` is the
 * session owner, the principal of `view:*`), or null when the workspace is
 * not in view mode or the variant is no view. The caller knows the config
 * volume serves the workspace.
 */
export async function loadConfigView(project: ViewProject, variant: ConfigReleaseVariant, owner: string | null): Promise<ConfigView | null> {
  const principal = viewPrincipalOf(variant, owner);
  if (!principal || !viewModeOn(project)) return null;
  // Read now, never memoized here (#14190): a grant or IAM write moves the key at the next load.
  const facts = await loadViewFacts(project.projectId, principal, generalAccessOn(project.metadata));
  const oneTree = resolveFeatureFlag(project.metadata, 'config_one_tree');
  return viewOf({ root: project.manifestPath ?? 'kortix.yaml', principal, ...facts, ...(oneTree ? { oneTree } : {}) });
}

/**
 * A key that moves whenever a view a session of agent `agentName` and owner
 * `owner` may get moves: its agent's view (none for `default`) and its
 * owner's (`view:*`). For a cache keyed before the session's variant is
 * known: the turn gate's desired release memo (trap T24). Null outside view
 * mode: no query with the flag off or the workspace unseeded, and no view
 * read when its config volume no longer serves it ({@link viewVersion}).
 */
export async function sessionViewsKey(project: ViewProject, agentName: string | null, owner: string | null): Promise<string | null> {
  if (!(await viewVersion(project))) return null;
  // A session bound to `default` gets no agent's view (`viewSessionAgent`): only its owner's can apply.
  const agent = namedAgent(agentName);
  const views = await Promise.all([agent ? loadConfigView(project, `view:${agent}`, owner) : null, loadConfigView(project, VIEW_OF_OWNER, owner)]);
  return views.map((view) => view?.key ?? '-').join(':');
}

// ─── OQ2: an agent change inside a view-mode session ───────────────────────

/** `default` and blank name no agent: the session's own runs (`namedAgent`, projects/lib/agent-access.ts). */
function namedAgent(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name !== 'default' ? name : null;
}

/**
 * What a request asks of the session's agent:
 * - `store`: `PUT …/sessions/:id/agent` stores `requested` as the session's
 *   agent. Any other value than the stored one is a change, `default`
 *   included (named to `default`, `default` to named).
 * - `turn`: a prompt runs `requested` for one turn. `default` or none asks
 *   for the session's own agent; a concrete agent other than the stored one
 *   (a `default`-bound session's included) is a change.
 */
export type AgentChange = 'store' | 'turn';

/**
 * The refusal of a request that changes a view-mode session's agent
 * ({@link AGENT_SWITCH_NEEDS_NEW_SESSION}), or null. A session that runs My
 * Kortix has no view to keep. A workspace not in view mode, or one git
 * serves, answers null (no query outside view mode).
 */
export async function viewAgentSwitchRefusal(
  project: ViewProject,
  sessionAgent: string | null,
  requested: unknown,
  change: AgentChange,
): Promise<{ error: string; code: typeof AGENT_SWITCH_NEEDS_NEW_SESSION_CODE } | null> {
  if (!AGENT_SWITCH_NEEDS_NEW_SESSION) return null;
  const current = namedAgent(sessionAgent);
  const next = namedAgent(requested);
  if (change === 'turn' && !next) return null;
  if (next === current || (current && isMyKortixAgentName(current))) return null;
  if (!(await viewVersion(project))) return null;
  const runs = current ? `runs the agent "${current}"` : "runs the workspace's default view";
  const target = next ? `"${next}"` : "the workspace's default agent";
  return {
    error: `This session ${runs} with its own view of the config. Start a new session to run ${target}.`,
    code: AGENT_SWITCH_NEEDS_NEW_SESSION_CODE,
  };
}
