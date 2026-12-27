import type { Actor } from './actor';
import type { FolderGrant } from '../drives/folders';
import type { KeyScopes } from './key-scope';
import { authorize, objectRuleFor } from './authorize';
import type { ObjectRule } from './authorize';
import { PROJECT_ACTIONS } from './actions';
import { loadConfigPrincipal } from './config-grant-store';
import { treeLevel, treeReadLevel, treeWriteAction } from './manifest-access';
import { CONFIG_TREE, NO_CONFIG_WRITES, RANK, SUGGESTION_ACCEPT_LEVEL, agentOfTree, generalOf, levelTreeOf, pathLevelAtLeast } from './path-level';
import type { GeneralAccess, LevelAccessFacts, PathLevel } from './path-level';

// ─── What accepting a person's suggestion asks (AD17) ────────────────────────

/**
 * What accepting a person's suggestion asks (AD17), stored on it when it is
 * held and each time a later write joins it (held-changes.ts): its read and
 * its merge test these, never the held files.
 */
export interface SuggestionRequirements {
  /** Each changed path that takes its level (a tree path), and the level its change needs: write, or manage (AD13). */
  paths: Array<{ tree: string; need: 'write' | 'manage' }>;
  /** The actions its section changes ask (check 3: the root manifest and the files it imports, AD29). */
  actions: string[];
  /** The agents and skills whose files it writes: a reader's agent and skill scope must use each. */
  agents: string[];
  skills: string[];
  /**
   * AD39: the paths the accepter must read (`/Config/skills/<slug>`, `/Config/skills`
   * itself, or a file's tree path): the change gives them to an agent
   * ({@link readsAdded}). Absent: none (a suggestion held before 2026-12-11).
   */
  reads?: string[];
}

/**
 * The requirements of a suggestion after write `next` joins it: each path
 * `next` changes takes `next`'s need (the held copy of that path is
 * `next`'s now); every other path keeps its need; actions, agents, skills
 * and the reads (AD39) add up. No `prior` (a new suggestion, or one held before requirements were
 * stored): `next`.
 */
export function joinRequirements(prior: SuggestionRequirements | null, next: SuggestionRequirements): SuggestionRequirements {
  if (!prior) return next;
  const paths = new Map(prior.paths.map((p) => [p.tree, p.need]));
  const own = new Map<string, 'write' | 'manage'>();
  for (const p of next.paths) if (own.get(p.tree) !== 'manage') own.set(p.tree, p.need);
  for (const [tree, need] of own) paths.set(tree, need);
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
  const reads = union(prior.reads ?? [], next.reads ?? []);
  return {
    paths: [...paths].map(([tree, need]) => ({ tree, need })).sort((a, b) => (a.tree < b.tree ? -1 : a.tree > b.tree ? 1 : 0)),
    actions: union(prior.actions, next.actions),
    agents: union(prior.agents, next.agents),
    skills: union(prior.skills, next.skills),
    ...(reads.length > 0 ? { reads } : {}),
  };
}

/** A stored {@link SuggestionRequirements}, read back from JSON; null for any other shape (fail closed). */
export function readRequirements(raw: unknown): SuggestionRequirements | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);
  const actions = strings(r.actions);
  const agents = strings(r.agents);
  const skills = strings(r.skills);
  const reads = r.reads === undefined ? undefined : strings(r.reads);
  if (!Array.isArray(r.paths) || !actions || !agents || !skills || reads === null) return null;
  const paths: SuggestionRequirements['paths'] = [];
  for (const p of r.paths as unknown[]) {
    const entry = p as { tree?: unknown; need?: unknown } | null;
    if (!entry || typeof entry.tree !== 'string' || (entry.need !== 'write' && entry.need !== 'manage')) return null;
    paths.push({ tree: entry.tree, need: entry.need });
  }
  return { paths, actions, agents, skills, ...(reads ? { reads } : {}) };
}

/**
 * A person's facts for the suggestions they may accept (AD17), loaded once
 * per request ({@link loadSuggestionAccepter}): their config grants, and
 * IAM's answer for each action asked, asked once.
 */
export interface SuggestionAccepter {
  grants: readonly Pick<FolderGrant, 'path' | 'level'>[];
  may: (action: string) => Promise<boolean>;
  /** The acting key's scope: it caps what a grant gives ({@link grantWithinScope}). */
  keyScopes?: KeyScopes | null;
  /** AD39: whether IAM's skill or agent rule closes `tree` (`/Config/skills/<slug>`, `/Config/agents/<name>.yaml`) to the person, as the read scope hides it. Absent: it closes none. */
  closed?: (tree: string) => Promise<boolean>;
  /** Stored general access ({@link ConfigAccessFacts.general}): the person's rule. Absent: the live rule. */
  general?: GeneralAccess;
}

/**
 * {@link SuggestionAccepter} of `actor` (a person) in `projectId`: the
 * project's config grants once; IAM asked each action, and its skill rule,
 * on first use.
 */
export async function loadSuggestionAccepter(actor: Actor, projectId: string, opts: { general?: boolean } = {}): Promise<SuggestionAccepter> {
  const access = await loadConfigPrincipal(actor, projectId, opts);
  const { grants, keyScopes } = access;
  const general = generalOf(access);
  const asked = new Map<string, Promise<boolean>>();
  return {
    grants,
    ...(keyScopes ? { keyScopes } : {}),
    ...(general ? { general } : {}),
    may: (action) => {
      let verdict = asked.get(action);
      if (!verdict) {
        verdict = authorize(actor, action, { type: 'project', id: projectId }).then((v) => v.allowed);
        asked.set(action, verdict);
      }
      return verdict;
    },
    closed: treeClosedFor(actor, projectId),
  };
}

/**
 * AD39: whether IAM's rule (`objectRuleFor`) closes skill folder
 * `/Config/skills/<slug>` and what is in it, or agent file `/Config/agents/<name>.yaml` (an agent's prompt
 * takes its level), to `actor`, as the read scope hides it; any other tree
 * path is never closed. Each rule is read once, on first use.
 */
export function treeClosedFor(actor: Actor, projectId: string): (tree: string) => Promise<boolean> {
  const rules: { skill?: Promise<ObjectRule>; agent?: Promise<ObjectRule> } = {};
  return async (tree) => {
    const skills = skillIdsOfTree(tree);
    const agent = skills.length === 0 ? agentOfTree(tree) : null;
    if (skills.length === 0 && agent === null) return false;
    const type = agent === null ? 'skill' : 'agent';
    const rule = await (rules[type] ??= objectRuleFor(actor, projectId, type));
    return agent === null ? skills.some((id) => !rule.usable(id)) : !rule.usable(agent);
  };
}

/**
 * AD39: the first path of `trees` ({@link readsAdded}) that the principal of
 * `f` does not read ({@link treeReadLevel}), with its level; null when it
 * reads each. `may` answers each path's write action and `project.file.read`
 * (IAM, asked once each by the caller), `closed` IAM's skill and agent rules.
 */
export async function unreadTree(
  trees: readonly string[],
  f: Pick<LevelAccessFacts, 'kind' | 'root' | 'grants' | 'seeded' | 'keyScopes' | 'general'> & {
    may: (action: string) => Promise<boolean>;
    closed?: (tree: string) => Promise<boolean>;
  },
): Promise<{ tree: string; level: PathLevel } | null> {
  for (const tree of new Set(trees)) {
    const action = treeWriteAction(tree, f.root);
    const level = treeReadLevel(tree, {
      kind: f.kind,
      root: f.root,
      grants: f.grants,
      ...(f.seeded ? { seeded: true } : {}),
      keyScopes: f.keyScopes ?? null,
      ...(f.general ? { general: f.general } : {}),
      writes: (await f.may(action)) ? new Set([action]) : NO_CONFIG_WRITES,
      fileRead: await f.may(PROJECT_ACTIONS.PROJECT_FILE_READ),
      closed: (await f.closed?.(tree)) ?? false,
    });
    if (!pathLevelAtLeast(level, 'read')) return { tree, level };
  }
  return null;
}

/** The skill slug of skill folder tree path `tree` (`/Config/skills/<slug>`), or null: `/Config/skills` itself, or no skill folder. */
function skillSlugOfTree(tree: string): string | null {
  const prefix = `${CONFIG_TREE.skills}/`;
  return tree.startsWith(prefix) && tree.length > prefix.length ? tree.slice(prefix.length) : null;
}

/**
 * The skill ids tree path `tree` can belong to: each folder of it below
 * `/Config/skills`, outermost first (`/Config/skills/team/review/notes.md`: `team`,
 * `team/review`, `team/review/notes.md`). A skill's id is the whole path of
 * its folder there, and the path alone does not say where it ends. A path is
 * closed when IAM closes one of them: an id no skill has is open, and a closed
 * skill closes what is in its folder, as the file reads do
 * (`buildResourceDenier`). Empty: `/Config/skills` itself, or no skill folder.
 */
export function skillIdsOfTree(tree: string): string[] {
  const names = skillSlugOfTree(tree)?.split('/') ?? [];
  return names.map((_, i) => names.slice(0, i + 1).join('/'));
}

/**
 * What a person lacks to accept a suggestion: a path below the level it
 * needs (`read`: a path it gives an agent, AD39), or an
 * action IAM refuses.
 */
type RequirementShortfall = { tree: string; need: 'read' | 'write' | 'manage'; level: PathLevel } | { action: string };

/**
 * Decision AD17: the first requirement of `req` that the person at `f` does
 * not hold, or null when they may accept it: at least
 * {@link SUGGESTION_ACCEPT_LEVEL} and the stored need on each path (their
 * rule and grants, {@link treeLevel}), read on each skill and file it gives
 * an agent (AD39, {@link treeReadLevel}), and each section action. The agent
 * and skill scope is the caller's to test (`agents`, `skills`).
 */
export async function requirementShortfall(req: SuggestionRequirements, f: SuggestionAccepter, root: string): Promise<RequirementShortfall | null> {
  for (const { tree, need } of req.paths) {
    // The level is asked where the path takes it: an agent's prompt at its agent file ({@link levelTreeOf}).
    const at = levelTreeOf(tree, root);
    const action = treeWriteAction(at, root);
    const allowed = await f.may(action);
    const level = treeLevel(at, {
      kind: 'person',
      grants: f.grants,
      may: (a) => a === action && allowed,
      automerge: false,
      root,
      keyScopes: f.keyScopes ?? null,
      ...(f.general ? { general: f.general } : {}),
    });
    const required = RANK[SUGGESTION_ACCEPT_LEVEL] > RANK[need] ? SUGGESTION_ACCEPT_LEVEL : need;
    if (!pathLevelAtLeast(level, required)) return { tree, need: required, level };
  }
  // AD39: read on each path the change gives an agent, as its writer needed it.
  const unread = await unreadTree(req.reads ?? [], {
    kind: 'person',
    root,
    grants: f.grants,
    keyScopes: f.keyScopes ?? null,
    may: f.may,
    ...(f.closed ? { closed: f.closed } : {}),
    ...(f.general ? { general: f.general } : {}),
  });
  if (unread) return { tree: unread.tree, need: 'read', level: unread.level };
  for (const action of req.actions) if (!(await f.may(action))) return { action };
  return null;
}
