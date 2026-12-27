import { AGENT_FILES_DIR } from '@kortix/manifest-schema';
import { actingTokenBinding } from './actor';
import type { Actor, Credential } from './actor';
import { authorize } from './authorize';
import type { ConfigAudience, Verdict } from './authorize';
import { configFolderOf, configRelativePath } from '../shared/config-folders';
import type { ConfigFolder } from '../shared/config-folders';
import { NO_PRIVATE_CHANNEL_FOLDERS, adminReaches, grantCounts, grantCovers, grantReaches, maxFolderAccess, pathWithinFolder, projectFolderGone } from '../drives/folders';
import type { FolderGrant, FolderLevel, FolderPrincipalType, FolderSubject } from '../drives/folders';
import { keyScopeAllows } from './key-scope';
import type { KeyScopes } from './key-scope';
import { PROJECT_ACTIONS } from './actions';
import type { TokenBinding } from '../types';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { serviceAccounts } from '@kortix/db';

export type PathLevel = 'none' | 'read' | 'write' | 'manage';

/** The config of a workspace (its config volume, or its repository) or its Files (the project drive). */
type PathStore = 'config' | 'files';

export const RANK: Record<PathLevel, number> = { none: 0, read: 1, write: 2, manage: 3 };

export function pathLevelAtLeast(have: PathLevel, need: Exclude<PathLevel, 'none'>): boolean {
  return RANK[have] >= RANK[need];
}

/** The project action that writes a config path. */
export type ConfigWriteAction =
  | typeof PROJECT_ACTIONS.PROJECT_AGENT_WRITE
  | typeof PROJECT_ACTIONS.PROJECT_SKILL_WRITE
  | typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE;

/**
 * The action that writes a file in each fixed config folder, as the direct
 * routes assert it. Keyed by `CONFIG_FOLDERS` (shared/config-folders.ts): a
 * folder added there does not compile until it has its action here.
 */
export const CONFIG_FOLDER_WRITE: Record<ConfigFolder, ConfigWriteAction> = {
  // The agent config route.
  agents: PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  // The skills route.
  skills: PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  // The files route.
  workflows: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  tools: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  evals: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  prompts: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  commands: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  connectors: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  triggers: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  'harnesses/opencode': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  '.kortix/opencode': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
};

/** The folder of root manifest `root`, with a trailing `/`: `''` for `kortix.yaml` (and for no root), `config/` for `config/kortix.yaml`. */
export function configRootDir(root: string | null | undefined): string {
  const path = (root && configRelativePath(root)) || '';
  return path.slice(0, path.lastIndexOf('/') + 1);
}

/**
 * Config path `path` as the fixed config folders of a workspace with root
 * manifest `root` see it: relative to the root's folder (`config/agents/a.md`
 * is `agents/a.md` for `config/kortix.yaml`). A path outside that folder is
 * left repository-relative, so a fixed folder at the repository root still
 * answers for it, as it does with the root at the top.
 */
function configRootRelative(path: string, root?: string | null): string {
  const relative = configRelativePath(path) ?? path;
  const dir = configRootDir(root);
  return dir && relative.startsWith(dir) ? relative.slice(dir.length) : relative;
}

/**
 * The action that writes `path` in the config, never looser than the answer
 * from the repository root: the fixed folder `path` is in from the
 * repository root, when that folder's action is not `project.file.write`;
 * else the fixed folder it is in beside root manifest `root`
 * ({@link configRootRelative}); else `project.file.write` (the files route).
 * So a root inside a fixed folder (`agents/kortix.yaml`) takes nothing away
 * from that folder. No root: `kortix.yaml`.
 */
export function configWriteAction(path: string, root?: string | null): ConfigWriteAction {
  const fromRepository = folderWrite(configFolderOf(path));
  return fromRepository !== PROJECT_ACTIONS.PROJECT_FILE_WRITE ? fromRepository : folderWrite(configFolderOf(configRootRelative(path, root)));
}

function folderWrite(folder: ConfigFolder | null): ConfigWriteAction {
  return folder ? CONFIG_FOLDER_WRITE[folder] : PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}

/**
 * Whether the principal may write `path` in the config, for a decision that
 * names one config path and no change (Bots: the agent folder key, the Bot
 * settings switch). `allowed` asks IAM for the path's write action; the
 * answer is the seam's {@link pathLevel} at write, today's rule.
 */
export async function mayWriteConfigPath(path: string, allowed: (action: ConfigWriteAction) => Promise<boolean>): Promise<boolean> {
  const action = configWriteAction(path);
  const facts: ConfigPathFacts = { writes: (await allowed(action)) ? new Set([action]) : NO_CONFIG_WRITES, hidden: null };
  return pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write');
}

/**
 * The config paths a principal must hold at write to write or remove
 * `path`: the path itself; for a remove in a `skills` folder also the
 * `agents` folder beside it, because the skills route's remove edits the
 * agents that name the skill: `agents` for the repository's top `skills/`,
 * `<root folder>agents` for the one beside root manifest `root`
 * (`config/agents` for `config/kortix.yaml`). Each path once.
 */
export function configWriteTargets(path: string, op: 'write' | 'remove', root?: string | null): string[] {
  const targets = [path];
  if (op === 'remove' && configFolderOf(path) === 'skills') targets.push('agents');
  if (op === 'remove' && configFolderOf(configRootRelative(path, root)) === 'skills') targets.push(`${configRootDir(root)}agents`);
  return [...new Set(targets)];
}

/** One principal's config facts for one request. */
export interface ConfigPathFacts {
  /** The config write actions IAM grants the principal, of those the request asked. An action not asked counts as not held. */
  writes: ReadonlySet<string>;
  /**
   * True for a path the agent and skill read scope hides: a file of an agent
   * or a skill IAM closes to the principal. Null: it hides no path (the scope
   * does not apply to the principal, or the decision point applies none:
   * apply-change today, whose routes hide agents and skills by name).
   */
  hidden: ((path: string) => boolean) | null;
  /**
   * The root manifest's path: the fixed config folders whose write action a
   * path takes are beside it ({@link configWriteAction}). Absent:
   * `kortix.yaml`. With `access`, `access.root` decides.
   */
  root?: string;
  /**
   * `path_access` on, and the config volume serves the workspace: the
   * Drive-style resolver answers ({@link configAccessLevel}). Absent: today's
   * rule.
   */
  access?: ConfigAccessFacts;
}

/** One principal's Files facts for one request: what `driveSubjectFor` loads. */
interface FilesPathFacts {
  grants: readonly FolderGrant[];
  subject: FolderSubject;
}

/** One principal's facts for one request, per store. A store with no facts answers none. */
export interface PathFacts {
  config?: ConfigPathFacts;
  files?: FilesPathFacts;
}

// replica-local: an immutable empty constant, never written.
export const NO_CONFIG_WRITES: ReadonlySet<string> = new Set();

/** What the principal of `facts` may do at `path` in `store`. Pure: it reads nothing. */
export function pathLevel(facts: PathFacts, store: PathStore, path: string): PathLevel {
  if (store === 'files') return facts.files ? filesLevel(path, facts.files) : 'none';
  return facts.config ? configLevel(path, facts.config) : 'none';
}

function configLevel(path: string, facts: ConfigPathFacts): PathLevel {
  if (facts.access) return path === CONFIG_TREE_ROOT ? rootLevel(facts.access) : configAccessLevel(path, facts, facts.access);
  if (facts.hidden?.(path)) return 'none';
  if (facts.writes.size === 0) return 'read';
  return facts.writes.has(configWriteAction(path, facts.root)) ? 'write' : 'read';
}

function filesLevel(path: string, { grants, subject }: FilesPathFacts): PathLevel {
  if (projectFolderGone(path, subject)) return 'none';
  const channels = subject.privateChannelFolders ?? NO_PRIVATE_CHANNEL_FOLDERS;
  let best: PathLevel = subject.admin && adminReaches(path, channels, subject) ? 'manage' : 'none';
  for (const g of grants) {
    if (best === 'manage') break;
    if (grantCounts(g, subject.projectFolderMade, subject.pathAccess) && grantCovers(g.path, path, channels) && grantReaches(g, subject)) best = maxFolderAccess(best, throughAgentCap(g, subject));
  }
  return best;
}

/**
 * Decision AD83: a grant to an agent that reaches a person only because they
 * may use that agent (`agentIds`, never their own `agentId`) gives read at
 * most while `agentsReadOnly` is set (`path_access` on). Write and manage
 * never pass through an agent: a direct write in Files would skip the
 * agent's approval rules.
 */
function throughAgentCap(g: FolderGrant, subject: FolderSubject): FolderLevel {
  if (!subject.agentsReadOnly || g.principalType !== 'agent' || g.principalId === subject.agentId) return g.level;
  return 'read';
}

// ─── Config with path_access on (Drive-style Access Plan A2.2) ─────────────

/**
 * Who a config write is decided for while `path_access` is on:
 * - `person`: a browser login, an OAuth token, a PAT with no session, Kortix
 *   itself (it writes as the account's earliest owner);
 * - `service_account`: a `kortix_sa_` bearer, and a bot key (a workspace key
 *   of a service account, with no governed agent grant);
 * - `agent`: a governed agent session, an agent key, or an activated agent
 *   session (its service account has a role, so IAM authorizes it as the
 *   service account): it acts as its agent (`authorize` step 5a). Its level
 *   is its service account's config grants and the agent rule (T3: the live
 *   rule writes only while it may automerge), and the
 *   session's hold rule decides whether a change below its level is held;
 * - `borrowed`: a session that acts as the person who starts it (My Kortix,
 *   a session-bound PAT, an ungoverned agent session that is not
 *   activated: a session of a workspace with no agents). It takes that
 *   person's rule at the person's own level (decision AD85, which
 *   superseded AD26's cap at read: write saves, read suggests), and no
 *   config grant to them or their teams (AD12, {@link loadConfigPrincipal}).
 *   While another person reaches the session, it keeps AD26's cap
 *   ({@link REACHED_BORROWED_LEVEL_CAP}).
 */
export type ConfigPrincipalKind = 'person' | 'service_account' | 'agent' | 'borrowed';

/**
 * The kind of the principal behind `credential`. `binding`: the PAT's token
 * row (`actingTokenBinding`); a PAT bound to a session or an agent grant is a
 * session (`isAgentSessionToken`). A sandbox token has no IAM identity: a
 * person whom IAM refuses every action.
 */
export function configPrincipalKind(credential: Credential, binding: Pick<TokenBinding, 'sessionId' | 'agentGrant'> | null): ConfigPrincipalKind {
  switch (credential.kind) {
    case 'service_account':
      return 'service_account';
    case 'agent_session':
      if (credential.agentPrincipal) return 'agent';
      if (credential.serviceAccountKey) return 'service_account';
      // Activated: IAM authorizes the session as its service account, so it acts as its agent.
      return credential.activated ? 'agent' : 'borrowed';
    case 'pat':
      return binding && (binding.sessionId != null || binding.agentGrant != null) ? 'borrowed' : 'person';
    default:
      return 'person';
  }
}

/**
 * {@link configPrincipalKind} for `actor`, a PAT's token binding read: the
 * config reads' own test ({@link loadConfigPrincipal}). `person` only for a
 * person's own credential.
 */
export async function configPrincipalKindOf(actor: Actor): Promise<ConfigPrincipalKind> {
  const credential = actor.credential;
  return configPrincipalKind(credential, credential.kind === 'pat' ? (await actingTokenBinding(actor)).binding : null);
}

/**
 * The areas of the config tree (decision AD81): `/Config` is the whole
 * repository, one Files folder that mirrors it path for path; its agent
 * folder `/Config/agents` and its skills folder `/Config/skills` keep their
 * own rule terms (`project.agent.write`, `project.skill.write`). A level on a
 * folder covers everything below it, `/Config` included, as in Drive.
 */
export const CONFIG_TREE = { agents: '/Config/agents', skills: '/Config/skills', config: '/Config' } as const;

/**
 * The root of the tree: `/Config`, the whole repository (AD81). No config
 * path is `/Config`: config paths are repository-relative, so it stands for
 * the root in {@link pathLevel}, which answers it by {@link rootLevel}.
 */
export const CONFIG_TREE_ROOT = CONFIG_TREE.config;

/** An agent file's name: one file of the agent folder, `<name>.yaml` or `.yml` (`agentFileIssues`, manifest-schema). */
const AGENT_FILE_NAME = /^[^/]+\.ya?ml$/i;

/**
 * The tree path of config path `configPath`, for a root manifest at `root`
 * (`kortix.yaml`, or `config/kortix.yaml`): `/Config/<path>`, the repository
 * path for path (decision AD81). Beside a root in a folder, the agent files
 * (`config/agents/<n>.yaml`) are `/Config/agents/<n>.yaml` and the skills
 * folder beside the root (`config/skills`, {@link skillsFolderOf}) is
 * `/Config/skills`, so the agent and skills areas sit at one place whatever
 * the root; every other path stays `/Config/<path>`. The repository root's
 * own `skills` folder there takes the level of `/Config/skills/<rest>`
 * ({@link levelTreePath}).
 */
export function treePath(configPath: string, root: string): string {
  const path = configRelativePath(configPath) ?? configPath;
  const agents = `${agentFolderOf(root)}/`;
  if (path.startsWith(agents) && AGENT_FILE_NAME.test(path.slice(agents.length))) return `${CONFIG_TREE.agents}/${path.slice(agents.length)}`;
  const skills = skillsFolderOf(root);
  if (path === skills) return CONFIG_TREE.skills;
  if (path.startsWith(`${skills}/`)) return `${CONFIG_TREE.skills}/${path.slice(skills.length + 1)}`;
  return `${CONFIG_TREE.config}/${path}`;
}

/** The skills folder beside root manifest `root`: `skills`, or `config/skills` for `config/kortix.yaml`. */
export function skillsFolderOf(root: string): string {
  return `${root.slice(0, root.lastIndexOf('/') + 1)}skills`;
}

/**
 * The tree path whose level config path `configPath` takes: its own tree
 * path ({@link treePath}), except a path of an agents folder: the one
 * beside the root (`agents`, or `config/agents` for `config/kortix.yaml`)
 * and the `agents` config folder of the repository root. The folder itself
 * takes `/Config/agents`, and `<folder>/<n>` and every path below or beside
 * it (`<folder>/<n>.md`, `<folder>/<n>/prompt.md`) take the agent file
 * `/Config/agents/<n>.yaml`. So the level of an agent's prompt is its
 * agent's: a grant on the prompt's own path never opens it, and the
 * closed-agent scope hides it by the agent's name. Beside a root in a folder
 * (`config/kortix.yaml`), the repository root's `skills` folder takes
 * `/Config/skills` the same way (`skills/<s>/…` takes
 * `/Config/skills/<s>/…`). Only the level moves: the Files tree still shows
 * the path where {@link treePath} puts it.
 */
export function levelTreePath(configPath: string, root: string): string {
  const tree = treePath(configPath, root);
  // An agent file is its own level tree path; any other path of an agents folder takes its agent file's (below).
  if (agentOfTree(tree) !== null) return tree;
  const name = agentFolderEntry(configPath, root);
  if (name !== null) return name ? `${CONFIG_TREE.agents}/${name}.yaml` : CONFIG_TREE.agents;
  // Beside a root in a folder, the repository root's `skills` folder takes the level of `/Config/skills`, as its write
  // action is `project.skill.write` (never looser than at the top, `configWriteAction`).
  const path = configRelativePath(configPath) ?? configPath;
  if (tree.startsWith(`${CONFIG_TREE.config}/`) && configFolderOf(path) === 'skills') {
    return path === 'skills' ? CONFIG_TREE.skills : `${CONFIG_TREE.skills}/${path.slice('skills/'.length)}`;
  }
  return tree;
}

/**
 * Every config path whose own level tree path ({@link ownLevelTreePath}) is
 * `tree`: the one {@link configTreeSource} names, and beside a root in a
 * folder (`config/kortix.yaml`), for `/Config/skills` and a path below it, the
 * repository root's `skills/<rest>` too. Config grants stand on level tree
 * paths, so a grant on `tree` names a file while any of these holds one.
 */
export function levelTreeSources(tree: string, root: string): string[] {
  const own = configTreeSource(tree, root);
  const out = own === null ? [] : [own];
  if (skillsFolderOf(root) === 'skills') return out;
  if (tree === CONFIG_TREE.skills) out.push('skills');
  else if (tree.startsWith(`${CONFIG_TREE.skills}/`)) out.push(`skills/${tree.slice(CONFIG_TREE.skills.length + 1)}`);
  return out;
}

/**
 * The level tree path ({@link levelTreePath}) of config path `configPath`
 * when it names that path itself: its own tree path, or the `/Config/skills` path
 * of the repository root's `skills` folder beside a root in a folder. Null
 * for a path whose level is another file's: a path of an agents folder that
 * is not the agent file beside the root (an agent's prompt takes its agent
 * file's level, and removing it never touches that file's grants).
 */
export function ownLevelTreePath(configPath: string, root: string): string | null {
  const level = levelTreePath(configPath, root);
  const path = configRelativePath(configPath) ?? configPath;
  return levelTreeSources(level, root).includes(path) ? level : null;
}

/**
 * The agent a path of an agents folder ({@link levelTreePath}) belongs to:
 * the first name below the folder, up to its first dot; `''` for the folder
 * itself; null for a path of no agents folder.
 */
function agentFolderEntry(configPath: string, root: string): string | null {
  const path = configRelativePath(configPath) ?? configPath;
  for (const folder of new Set([`${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`, AGENT_FILES_DIR])) {
    if (path === folder) return '';
    if (path.startsWith(`${folder}/`)) return path.slice(folder.length + 1).split('/')[0]!.split('.')[0]!;
  }
  return null;
}

/**
 * The action whose rule decides config path `configPath` at its level tree
 * path `tree`: `project.agent.write` in `/Config/agents`, else the action that
 * writes the path beside root manifest `root` ({@link configWriteAction},
 * never looser than at the repository root).
 */
export function levelAction(configPath: string, tree: string, root: string | undefined): ConfigWriteAction {
  return pathWithinFolder(tree, CONFIG_TREE.agents) ? PROJECT_ACTIONS.PROJECT_AGENT_WRITE : configWriteAction(configPath, root);
}

/**
 * The tree path whose level tree path `tree` takes ({@link levelTreePath}
 * of its config path): `/Config/agents/<n>.md` takes `/Config/agents/<n>.yaml`,
 * `/Config/agents` takes `/Config/agents`; every other tree path, and one that is
 * no config path, takes its own.
 */
export function levelTreeOf(tree: string, root: string): string {
  const source = configTreeSource(tree, root);
  return source ? levelTreePath(source, root) : tree;
}

/** What a principal may do, as IAM answers it for this request: `authorize` of each config write action asked. */
export type ConfigMay = (action: ConfigWriteAction) => boolean;

/**
 * A person's or a service account's level at a config path from its role
 * (live, per request, never stored). It equals today's check 2: write when
 * IAM grants the action that writes the path today
 * ({@link configWriteAction} of the config path, beside root manifest
 * `root`), manage for an agent file (`/Config/agents`) with `project.agent.write`.
 * Below write, the read terms (Drive-style Access Plan A4.1): `/Config/agents`
 * reads with no action (`project.read` reads every agent's view); `/Config/skills`
 * and `/Config` read only with `project.file.read` (`fileRead`), else none.
 * The usable agents and skills are the read scope's `hidden`
 * ({@link configAccessLevel}).
 */
export function roleRule(may: ConfigMay, configPath: string, tree: string, fileRead = true, root?: string): PathLevel {
  return liveRule(may, configPath, tree, fileRead, root);
}

/**
 * An agent's level at a config path while no seeded grant decides it (the
 * live agent rule): the same as {@link roleRule}, where `may` and `fileRead`
 * are IAM's answers for the agent, its list ∩ ceiling. The automerge term
 * joins it with the write decision (A3); the seed (A2.3) freezes it into
 * grants.
 */
export function agentRule(may: ConfigMay, configPath: string, tree: string, fileRead = true, root?: string): PathLevel {
  return liveRule(may, configPath, tree, fileRead, root);
}

function liveRule(may: ConfigMay, configPath: string, tree: string, fileRead: boolean, root: string | undefined): PathLevel {
  const action = levelAction(configPath, tree, root);
  if (may(action)) return action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
  return fileRead || pathWithinFolder(tree, CONFIG_TREE.agents) ? 'read' : 'none';
}

/**
 * The best level of `grants` at tree path `tree`: a grant covers its path
 * and everything below it (`pathWithinFolder`); a grant on a file covers that
 * file alone. None: no grant covers it.
 */
export function grantLevel(grants: readonly Pick<FolderGrant, 'path' | 'level'>[], tree: string): PathLevel {
  let best: PathLevel = 'none';
  for (const g of grants) if (RANK[g.level] > RANK[best] && pathWithinFolder(tree, g.path)) best = g.level;
  return best;
}

/** The config facts of one principal with `path_access` on: loaded once per request. */
export interface ConfigAccessFacts {
  kind: ConfigPrincipalKind;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The config grants that reach the principal ({@link loadConfigPrincipal}). */
  grants: readonly FolderGrant[];
  /** Every config grant of the project, to whomever (AD28 reads another agent's). Absent: the caller read none. */
  projectGrants?: readonly FolderGrant[];
  /**
   * Every stored general access row of the project (A2.12), "Can list"
   * rows (AD82) included, read with the grants while stored general access
   * is on, for any principal kind: a removal that clears one needs manage
   * ({@link GENERAL_ROW_REMOVAL_NEEDS_MANAGE}). Absent: stored general
   * access is off, or the caller read none.
   */
  projectGeneral?: readonly (GeneralAccessRow | GeneralListRow)[];
  /**
   * The workspace was seeded (A2.3, {@link pathAccessSeedOf}): an agent's
   * level is its grants only, never its live rule. Absent or false: the live
   * agent rule still decides (T12: a flag that resolves on without the switch seeds nothing).
   */
  seeded?: boolean;
  /**
   * The workspace's `config_one_tree` (One Tree Plan P1): app source
   * (`apps/<slug>/`) is in the tree and takes its level like every tree
   * path; only `memory/` is workspace content. Absent or false: the split.
   */
  oneTree?: boolean;
  /**
   * The principal holds `project.file.read`, the read term of the rule at
   * `/Config/skills` and `/Config` ({@link roleRule}). Absent: the decision point
   * asked its own read right before it asks the level, and that right
   * stands for the term. Every read of the read scope today does (the file
   * and version routes ask `project.file.read`, a change request's diff
   * `project.gitops.read`, a by-name route `project.read`), and so does
   * check 2, which decides no read.
   */
  fileRead?: boolean;
  /**
   * The scope of the workspace key the principal acts with (a PAT with
   * `account_tokens.scopes`): it caps the level. A config grant never raises
   * a path above read where the scope does not hold the path's write action
   * ({@link grantWithinScope}). Absent: no key scope (a browser login, an
   * unscoped PAT, a session).
   */
  keyScopes?: KeyScopes | null;
  /**
   * Stored general access is on ({@link generalAccessOn}) and the principal
   * is a person or a borrowed session ({@link GENERAL_ACCESS_KINDS}): its rule
   * is {@link personRule} of these facts, not its role's. Absent: the live
   * rule.
   */
  general?: GeneralAccess;
  /**
   * The workspace role of the principal is owner or admin
   * (`workspaceRoleFor`): manage at the root ({@link CONFIG_TREE_ROOT}).
   * Read only at the root, and only for a person or a service account
   * ({@link rootLevel}). Absent: false.
   */
  ownerOrAdmin?: boolean;
  /**
   * Decision AD82: the tree paths where a general access row at "Can list"
   * reaches the principal (stored general access on): it sees the names
   * there and below, and opens nothing. Never a level: no content decision
   * reads it, only the listings ({@link listedTreePath}). A person and a
   * borrowed session by their audience; an agent, and a borrowed session
   * another person reaches ({@link othersReach}), by the workspace's rows (it
   * sees names so it can ask). Absent: none.
   */
  listed?: readonly string[];
  /**
   * A borrowed session that is not its person's alone: another person
   * reaches it (shared, in a Space they see, the reach mark, a Bot's chat:
   * drives/session-reach.ts `sessionIsPersonsAlone`). It acts for no one
   * person, so its level is capped at {@link REACHED_BORROWED_LEVEL_CAP} and
   * it reads nothing at its person's level ({@link configLevelReads}).
   * Absent: false.
   */
  othersReach?: boolean;
}

/**
 * Whether tree path `tree` is listed for `access` (AD82): a "Can list" row
 * reaching it covers the path, at its level tree path (an agent's folder
 * takes its file's). The caller asks it only where the level is none.
 */
export function listedTreePath(tree: string, access: Pick<ConfigAccessFacts, 'listed' | 'root'>): boolean {
  if (!access.listed?.length) return false;
  const at = levelTreeOf(tree, access.root);
  return access.listed.some((row) => pathWithinFolder(tree, row) || pathWithinFolder(at, row));
}

/**
 * The level a config grant gives at tree path `tree`, whose write action is
 * `action`, under the acting key's scope: `granted`, but at most read where
 * the scope does not hold `action`; and in `/Config/skills` and `/Config`, which
 * read only with `project.file.read` ({@link roleRule}), none where the key
 * may not read files: its scope leaves `project.file.read` out, or IAM
 * refuses it the read (`fileRead` false: the scope holds it, the role does
 * not). The raw read routes decide the same: a key reads a file only with
 * `project.file.read`, never through a grant
 * (projects/lib/http-project-access.ts `ConfigRequestPaths`). A key never
 * exceeds its scope, and a grant to its person does not widen it. `fileRead`
 * absent: the decision point asked the read itself.
 */
export function grantWithinScope(granted: PathLevel, tree: string, action: string, keyScopes: KeyScopes | null | undefined, fileRead?: boolean): PathLevel {
  if (!keyScopes || granted === 'none') return granted;
  const readsFiles = fileRead !== false && keyScopeAllows(keyScopes, PROJECT_ACTIONS.PROJECT_FILE_READ);
  if (!readsFiles && !pathWithinFolder(tree, CONFIG_TREE.agents)) return 'none';
  return RANK[granted] > RANK.read && !keyScopeAllows(keyScopes, action) ? 'read' : granted;
}

/**
 * Decision AD77 (Drive-style Access Plan A8.2): an agent whose own rules
 * leave `project.file.read` out (`fileRead` false) reads no config path
 * outside `/Config/agents`, whatever is shared with it. Its session's view and the
 * raw read routes decide the same (config-releases/view.ts
 * `AGENT_FILES_WITHOUT_FILE_READ`, decision Q3): a grant does not widen an
 * agent's own rules, as it does not widen a key's scope
 * ({@link grantWithinScope}). A person's share is not capped: a role without
 * the read still reads what is shared with them.
 */
export function grantWithinAgentRules(granted: PathLevel, tree: string, kind: ConfigAccessFacts['kind'], fileRead: boolean | undefined): PathLevel {
  return kind === 'agent' && fileRead === false && !pathWithinFolder(tree, CONFIG_TREE.agents) ? 'none' : granted;
}

/** What {@link configAccessLevel} reads of {@link ConfigAccessFacts}: a grant's path and level only. */
export type LevelAccessFacts = Omit<ConfigAccessFacts, 'grants' | 'projectGrants' | 'projectGeneral'> & { grants: readonly Pick<FolderGrant, 'path' | 'level'>[] };

/**
 * The shared max-level rule chain: seeded agent, closed share or hidden path
 * gives no rule; stored general access stands in the rule slot (capped or
 * floored by its caller); otherwise the caller's live rule. A grant wins when
 * RANK ranks it higher than the rule.
 */
export function ruleLevel(input: {
  tree: string;
  action: string;
  seeded: boolean;
  closed?: boolean;
  hidden?: boolean;
  general: GeneralAccess | null;
  keyScopes: KeyScopes | null | undefined;
  fileRead?: boolean;
  live: () => PathLevel;
  granted: PathLevel;
  generalCap?: PathLevel;
  generalFloor?: PathLevel;
}): PathLevel {
  let rule: PathLevel;
  if (input.seeded || input.closed || input.hidden) rule = 'none';
  else if (input.general) {
    let level = grantWithinScope(personRule(input.tree, input.general), input.tree, input.action, input.keyScopes, input.fileRead);
    if (input.generalCap) level = minLevel(level, input.generalCap);
    if (input.generalFloor) level = maxLevel(level, input.generalFloor);
    rule = level;
  } else rule = input.live();
  return RANK[input.granted] > RANK[rule] ? input.granted : rule;
}

/**
 * The level at config path `path` with `path_access` on: the best of the
 * principal's rule (an agent's live rule, else its role's; a borrowed
 * session's is its person's) and its config grants. A path the read scope
 * hides (`hidden`: a file of an agent or a skill IAM closes to the
 * principal) takes no rule; a grant still opens it. Stored general access is
 * a rule too (decision AD45): general access on `/Config/agents` reaches only the
 * agents the person may use, and an agent IAM closes stays hidden until it is
 * shared with them.
 */
export function configAccessLevel(path: string, facts: Pick<ConfigPathFacts, 'writes' | 'hidden'>, access: LevelAccessFacts): PathLevel {
  const tree = levelTreePath(path, access.root);
  const may: ConfigMay = (action) => facts.writes.has(action);
  const fileRead = access.fileRead ?? true;
  const action = levelAction(path, tree, access.root);
  const granted = grantWithinAgentRules(grantWithinScope(grantLevel(access.grants, tree), tree, action, access.keyScopes, access.fileRead), tree, access.kind, access.fileRead);
  return ruleLevel({
    tree,
    action,
    // Grants only, once seeded: the agent's `kortix_permissions` no longer move a path's level (T10).
    seeded: access.kind === 'agent' && access.seeded === true,
    hidden: facts.hidden?.(path) === true,
    general: generalOf(access),
    keyScopes: access.keyScopes,
    fileRead: access.fileRead,
    live: () => (access.kind === 'agent' ? agentRule(may, path, tree, fileRead, access.root) : roleRule(may, path, tree, fileRead, access.root)),
    granted,
  });
}

// ─── Stored general access (Drive-style Access Plan A2.12, AD38, AD40, AD43) ───

/**
 * A stored general access row (decision AD40): a config grant
 * (`object_type = 'config'`, a folder role) to the whole workspace
 * (`principal_type = 'project'`, audience `workspace`) or to whoever holds a
 * role (`principal_type = 'role'`, audience `role`, `roleId`). The seed
 * writes one per top folder (`source = 'seed'`); a person who manages the
 * path changes it (`manual`).
 */
export interface GeneralAccessRow {
  grantId: string;
  path: string;
  level: FolderLevel;
  audience: 'workspace' | 'role';
  /** The role whose holders the row reaches; null for the workspace row. */
  roleId: string | null;
  source: string;
}

/**
 * A stored general access row at "Can list" (decision AD82, role
 * `folder-lister`): it shows names and opens nothing, so it never enters
 * {@link GeneralAccessRow} or any level. {@link listConfigRows} returns it
 * apart (`listed`).
 */
export type GeneralListRow = Omit<GeneralAccessRow, 'level'> & { level: 'list' };

/** A general access row as a share dialog shows it: a content level, or "Can list" (AD82). */
export type ShownGeneralRow = GeneralAccessRow | GeneralListRow;

/** The system role of a "Can list" row (migration 20261216221816996_folder_lister_role). */
export const LIST_ROLE = 'folder-lister';

/**
 * One person's general access in one workspace ({@link loadConfigPrincipal}):
 * whether they are a workspace owner or admin (they manage every config
 * path, AD43), and the general rows that reach them: the workspace's, and
 * those of each role they hold there.
 */
export interface GeneralAccess {
  ownerOrAdmin: boolean;
  rows: readonly Pick<FolderGrant, 'path' | 'level'>[];
}

/**
 * The principal kinds stored general access decides for (AD38): a person,
 * and a borrowed session, which takes its person's rule (AD85: at the
 * person's level). An agent (decision AD43: its IAM role and Bot capabilities stay)
 * and a service account (a `kortix_sa_` bearer, a bot key: no person stands
 * behind it) keep their live rule. Fail closed: no general row widens a
 * principal that is not a person.
 */
export const GENERAL_ACCESS_KINDS: ReadonlySet<ConfigPrincipalKind> = new Set(['person', 'borrowed']);

/**
 * A person's rule at tree path `tree` with stored general access (decision
 * AD38): manage for a workspace owner or admin (AD43: no stored setting
 * lowers it), else the best general row that reaches them there. It stands
 * where {@link roleRule} stood; the caller caps it by the key scope
 * ({@link grantWithinScope}), as before. As a
 * rule, the agent read scope still narrows it (decision AD45: an agent IAM
 * closes stays hidden until shared), and a grant still opens such a path.
 */
export function personRule(tree: string, general: GeneralAccess): PathLevel {
  return general.ownerOrAdmin ? 'manage' : grantLevel(general.rows, tree);
}

/**
 * The general access of a person (`audience`, IAM's `configAudienceOf`) from
 * the general rows of the workspace `rows`: the workspace's row and the rows
 * of each role they hold; none when they do not reach the workspace.
 */
export function generalAccessFor(audience: ConfigAudience, rows: readonly Pick<GeneralAccessRow, 'audience' | 'roleId' | 'path' | 'level'>[]): GeneralAccess {
  return {
    ownerOrAdmin: audience.ownerOrAdmin,
    rows: audience.reaches ? rows.filter((r) => r.audience === 'workspace' || (r.roleId !== null && audience.roleIds.has(r.roleId))) : [],
  };
}

/** The general access of `access` when it decides its rule ({@link GENERAL_ACCESS_KINDS}), else null: the live rule. */
export function generalOf(access: { kind: ConfigPrincipalKind; general?: GeneralAccess }): GeneralAccess | null {
  return access.general && GENERAL_ACCESS_KINDS.has(access.kind) ? access.general : null;
}

/**
 * Whether stored general access decides a person's rule in the workspace of
 * `metadata` (Drive-style Access Plan A2.12): `path_access` resolves on and
 * the seed marker carries `general` ({@link pathAccessGeneralOf}). A
 * workspace seeded before general access keeps the live rule until its next
 * seed or switch. Reads the row only.
 */
export function generalAccessOn(metadata: unknown): boolean {
  return pathAccessGeneralOf(metadata) && resolveFeatureFlag(metadata, 'path_access');
}

/**
 * Whether the seed marker of `metadata` says the "Can list" step ran
 * (decision AD82, projects/path-access-seed.ts `seedListAccess`): it writes
 * the default rows once per workspace, so a manager's "No access" stays.
 */
export function pathAccessListOf(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const marker = (metadata as Record<string, unknown>)[PATH_ACCESS_SEED_KEY];
  return !!marker && typeof marker === 'object' && (marker as Record<string, unknown>).list === true;
}

/** Whether the seed marker of `metadata` says the general access rows were written ({@link PathAccessSeedMarker.general}). */
export function pathAccessGeneralOf(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const marker = (metadata as Record<string, unknown>)[PATH_ACCESS_SEED_KEY];
  return !!marker && typeof marker === 'object' && (marker as Record<string, unknown>).general === true;
}

/** Whether the general access of `access` reads every area folder of the config tree, `/Config` itself included, so every path ({@link personRule}, the key scope applied). */
export function generalReadsEveryTop(access: Pick<ConfigAccessFacts, 'kind' | 'general' | 'keyScopes' | 'fileRead' | 'root'>): boolean {
  const general = generalOf(access);
  if (!general) return true;
  return CONFIG_TREE_FOLDERS.every((top) => {
    const folder = configTreeSource(top, access.root)!;
    // `/Config` itself, not the rest's trees: a path made at the top later takes its level (AD81).
    return pathLevelAtLeast(grantWithinScope(personRule(top, general), top, levelAction(folder, top, access.root), access.keyScopes, access.fileRead), 'read');
  });
}

export const LEVEL_BY_ROLE: Record<string, FolderLevel> = { 'folder-reader': 'read', 'folder-writer': 'write', 'folder-manager': 'manage' };

// ─── The root and the workspace repository (owner decision M1, Drive-style Access Plan A4.5) ───

/**
 * The level at the root ({@link CONFIG_TREE_ROOT}, `/Config`, the whole
 * repository) with `path_access` on: manage for a person or a service
 * account whose workspace role is owner or admin (`ownerOrAdmin`, as the
 * share routes decide it, AD18), else the best config grant stored on
 * `/Config` itself (a share of `/Config`, the creator's seed, AD55), else
 * none. A level below the root, on `/Config/agents` and `/Config/skills`
 * included, never lifts the root, as in Drive. General access never lifts
 * it either. A session or an agent takes no role here (AD12).
 */
function rootLevel(access: ConfigAccessFacts): PathLevel {
  const role: PathLevel = access.ownerOrAdmin === true && (access.kind === 'person' || access.kind === 'service_account') ? 'manage' : 'none';
  const granted = grantLevel(access.grants, CONFIG_TREE_ROOT);
  return RANK[granted] > RANK[role] ? granted : role;
}

/**
 * Owner decision M1 (Drive-style Access Plan A4.5, replaces AD33): in view
 * mode, the workspace repository (clone, fetch, pull and push through the
 * Git proxy, its project snapshot, a raw git token, a collaborator invite)
 * is open only to a person or a service account with manage at the root
 * ({@link pathLevel} at {@link CONFIG_TREE_ROOT}): workspace owners and
 * admins. An agent and a session never get it, whatever they hold at the
 * root: a session's box holds its view (A5), and people reach files through
 * Files and `kortix config pull` / `kortix config push`. The caller still
 * asks the operation's own IAM action (a key's scope, a policy condition).
 */
export function mayUseWorkspaceGit(access: ConfigAccessFacts): boolean {
  if (access.kind !== 'person' && access.kind !== 'service_account') return false;
  return pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden: null, access } }, 'config', CONFIG_TREE_ROOT) === 'manage';
}

/** The refusal code of {@link mayUseWorkspaceGit}: the Git proxy's `X-Kortix-Error-Code`, a route's `code`. */
export const GIT_NEEDS_MANAGE_CODE = 'git_needs_manage';

/** The refusal of {@link mayUseWorkspaceGit}, for a person at a terminal or an agent reading `remote:` lines. */
export const GIT_NEEDS_MANAGE_MESSAGE =
  `Git access to this workspace needs manage at its root (${GIT_NEEDS_MANAGE_CODE}): workspace owners and admins clone, fetch and push it while ` +
  'Drive-style access is on, and a session or an agent key never does. Read and change files with `kortix config pull` and `kortix config push`, or in Files.';

/** The source of a read grant a person gets through an agent they may use (AD83, {@link agentReadGrants}): never stored. */
export const VIA_AGENT_SOURCE = 'via_agent';

/** The agents of a project with a service account: the account and the agent's name (`service_accounts.agent_name`). */
export async function projectAgentAccounts(projectId: string): Promise<Array<{ serviceAccountId: string; agentName: string }>> {
  const rows = await db
    .select({ serviceAccountId: serviceAccounts.serviceAccountId, agentName: serviceAccounts.agentName })
    .from(serviceAccounts)
    .where(and(eq(serviceAccounts.projectId, projectId), eq(serviceAccounts.status, 'active')));
  return rows.flatMap((r) => (r.agentName ? [{ serviceAccountId: r.serviceAccountId, agentName: r.agentName }] : []));
}

// ─── Read gates with path_access on (Drive-style Access Plan A2.11) ─────────

/**
 * IAM's refusal of `project.file.read` to `actor` in `projectId`, null when
 * IAM allows it (one IAM answer). The read term of a write with `path_access`
 * on (A4.5): without it a caller writes only a path a level opens, as it
 * reads (projects/config-source/apply-change.ts `unreadPathRefusal`). The
 * refusal carries the action, for a denial that names it.
 */
export async function fileReadRefusal(actor: Actor, projectId: string): Promise<{ action: string; verdict: Verdict } | null> {
  const verdict = await authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, { type: 'project', id: projectId });
  return verdict.allowed ? null : { action: PROJECT_ACTIONS.PROJECT_FILE_READ, verdict };
}

/**
 * A person's level at config path `configPath` for a read gate that IAM
 * refused `project.file.read`: the role rule with no write action and no
 * file read ({@link roleRule}: read in `/Config/agents`, none in `/Config/skills` and
 * `/Config`) and the config grants that reach them, at its level tree path
 * ({@link levelTreePath}: an agent's prompt at its agent file). The read
 * scope hides the agents and skills IAM closes after the gate
 * (projects/lib/project-resources.ts), so this level asks no scope. A write
 * action never counts here: the gate asks a read.
 */
export function gateReadLevel(configPath: string, root: string, grants: readonly Pick<FolderGrant, 'path' | 'level'>[], general?: GeneralAccess): PathLevel {
  const tree = levelTreePath(configPath, root);
  // Stored general access (A2.12): the person's general rows stand for the rule.
  const rule = general ? personRule(tree, general) : roleRule(() => false, configPath, tree, false, root);
  return maxLevel(rule, grantLevel(grants, tree));
}

/**
 * Whether a person reads some config path in folder `folder` (a config path;
 * `''`: the whole config) by {@link gateReadLevel}: the folder's own level,
 * an agents folder inside it (the rule reads `/Config/agents`), or a config grant
 * on a path inside it. A listing, an archive, a search and the config
 * versions ask it; the read scope then filters each path by its level.
 */
export function gateReadsUnder(folder: string, root: string, grants: readonly Pick<FolderGrant, 'path' | 'level'>[], general?: GeneralAccess): boolean {
  if (folder === '' || pathLevelAtLeast(gateReadLevel(folder, root, grants, general), 'read')) return true;
  const inside = (path: string) => path.startsWith(`${folder}/`);
  // The rule reads `/Config/agents`; stored general access only where it reaches it.
  const agentsRead = !general || pathLevelAtLeast(personRule(CONFIG_TREE.agents, general), 'read');
  if (agentsRead && [agentFolderOf(root), AGENT_FILES_DIR].some(inside)) return true;
  const rows = general && !general.ownerOrAdmin ? [...grants, ...general.rows] : grants;
  return rows.some((g) => pathLevelAtLeast(g.level, 'read') && levelTreeSources(g.path, root).some(inside));
}

/**
 * What a config read gate asks of the level (projects/lib/http-project-access.ts
 * `ConfigRequestPaths`): `paths`, each read; with `under`, the folders each
 * listed ({@link gateReadsUnder}).
 */
export interface ConfigReadRequest {
  paths: readonly string[];
  under?: boolean;
}

/**
 * Whether the role rule at `fileRead` (IAM's `project.file.read` answer)
 * reads every top folder of the config tree ({@link roleRule}): `/Config/agents`
 * always, `/Config/skills` and `/Config` only with the read. A read scope applies
 * to a caller it leaves a top folder below read
 * (projects/lib/project-resources.ts `scopeRules`), whatever IAM's agent and
 * skill rules let it use.
 */
export function roleRuleReadsEveryTop(fileRead: boolean, root: string): boolean {
  return CONFIG_TREE_FOLDERS.every((top) => {
    const folder = configTreeSource(top, root)!;
    return pathLevelAtLeast(roleRule(() => false, folder, top, fileRead, root), 'read');
  });
}

/**
 * A person's level on the project folder (`/Project`) from the project
 * actions it follows (drives/project-folder.ts `personProjectFolderLevel`):
 * write with `project.file.write` and `project.gitops.push` (what
 * `PUT /workspaces/:id/files/content` asks), read with `project.file.read`,
 * else null: no grant.
 */
export function projectFolderLevelOf(held: { read: boolean; write: boolean; push: boolean }): 'read' | 'write' | null {
  if (held.write && held.push) return 'write';
  return held.read ? 'read' : null;
}

type CuratedMemoryAction = typeof PROJECT_ACTIONS.PROJECT_FILE_READ | typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE;

/** The curated Memory API only writes that folder, never Git or other Files. */
export async function curatedMemoryRights(may: (action: CuratedMemoryAction) => Promise<boolean>): Promise<{ read: boolean; write: boolean }> {
  const [read, write] = await Promise.all([may(PROJECT_ACTIONS.PROJECT_FILE_READ), may(PROJECT_ACTIONS.PROJECT_FILE_WRITE)]);
  return { read: read || write, write };
}

/**
 * A session credential's levels on the project folder while `path_access` is
 * on (decision AD98; drives/project-folder.ts `sessionProjectFolderLevels`),
 * from its kind and the project actions it holds. `base` covers `/Project`,
 * `memory` covers `/Project/Memory`. Null: no grant.
 * - `borrowed` (a session acting as its person): the person's level on both.
 * - any other (an agent): `read` with `project.file.read`, else null; on
 *   memory the person rule's `write`, so its memory writes keep working. A
 *   folder a person shared with the agent counts as a stored grant on top.
 */
export function sessionProjectFolderLevelsOf(
  kind: ConfigPrincipalKind,
  held: { read: boolean; write: boolean; push: boolean },
): { base: 'read' | 'write'; memory: 'read' | 'write' } | null {
  const person = projectFolderLevelOf(held);
  if (kind === 'borrowed') return person ? { base: person, memory: person } : null;
  if (!held.read) return null;
  return { base: 'read', memory: person === 'write' ? 'write' : 'read' };
}

/** The project actions {@link projectFolderAudienceLevel} asks. */
export const PROJECT_FOLDER_ACTIONS: readonly string[] = [PROJECT_ACTIONS.PROJECT_FILE_READ, PROJECT_ACTIONS.PROJECT_FILE_WRITE, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH, PROJECT_ACTIONS.PROJECT_WRITE];

/**
 * What a person, a role or an agent has on `/Project` by the project actions
 * it holds, no stored grant counted: the level the switch to one tree keeps
 * (projects/one-tree/). A person with `project.write` manages every folder
 * (the admin rule of Files); an agent takes no admin rule.
 */
export function projectFolderAudienceLevel(kind: 'person' | 'agent', may: (action: string) => boolean): 'read' | 'write' | 'manage' | null {
  const held = { read: may(PROJECT_ACTIONS.PROJECT_FILE_READ), write: may(PROJECT_ACTIONS.PROJECT_FILE_WRITE), push: may(PROJECT_ACTIONS.PROJECT_GITOPS_PUSH) };
  if (kind === 'agent') return sessionProjectFolderLevelsOf('agent', held)?.base ?? null;
  return may(PROJECT_ACTIONS.PROJECT_WRITE) ? 'manage' : projectFolderLevelOf(held);
}

// ─── Config grants: the tree, the seed, the store (Drive-style Access Plan A2.3, A2.5) ───

/** `path` is a config tree path: one of the tree's top folders, or a path below one. */
export function isConfigTreePath(path: string): boolean {
  return Object.values(CONFIG_TREE).some((top) => pathWithinFolder(path, top));
}

/**
 * The level at tree path `tree` (a file or a folder of the config tree) with
 * `path_access` on, for the share routes (design §1 `roleRule` and
 * `agentRule`): the best of the principal's rule and its config grants.
 * `tree` is a level tree path ({@link levelTreeOf}). The rule: the tree
 * path's write action ({@link configTreeWriteAction}) gives manage in
 * `/Config/agents` and write elsewhere; else `/Config/agents` reads (every member holds
 * `project.read`), and `/Config/skills` and `/Config` read with
 * `project.file.read`, else none. A seeded agent takes its grants only.
 * `may` answers the write action and `project.file.read`.
 *
 * The agent and skill read scope (`scope`): a path of an agent or a skill
 * IAM closes to the principal takes no rule, as on a read
 * ({@link configAccessLevel} `hidden`), stored general access included
 * (decision AD45); a grant still opens it. A folder
 * that holds such a path (`/Config/agents` while IAM closes an agent) gives write
 * by the rule, never manage: a share of it would open what the principal
 * cannot see. The key scope caps the grants ({@link grantWithinScope}).
 */
export function configShareLevel(
  tree: string,
  root: string,
  may: (action: string) => boolean,
  access: Pick<ConfigAccessFacts, 'kind' | 'grants' | 'seeded' | 'keyScopes' | 'general'>,
  scope: { closed: boolean; holdsClosed: boolean } = { closed: false, holdsClosed: false },
): PathLevel {
  const action = configTreeWriteAction(tree, root);
  const inAgents = pathWithinFolder(tree, CONFIG_TREE.agents);
  const granted = grantWithinAgentRules(grantWithinScope(grantLevel(access.grants, tree), tree, action, access.keyScopes), tree, access.kind, may(PROJECT_ACTIONS.PROJECT_FILE_READ));
  return ruleLevel({
    tree: tree,
    action,
    seeded: access.kind === 'agent' && access.seeded === true,
    closed: scope.closed,
    general: generalOf(access),
    keyScopes: access.keyScopes,
    generalCap: scope.holdsClosed ? 'write' : undefined,
    live: () =>
      may(action)
        ? inAgents && !scope.holdsClosed
          ? 'manage'
          : 'write'
        : inAgents || may(PROJECT_ACTIONS.PROJECT_FILE_READ)
          ? 'read'
          : 'none',
    granted,
  });
}

/** The write action a path of the tree takes, for the share dialog's general access (the role rule). */
export function configTreeWriteAction(tree: string, root: string): ConfigWriteAction {
  const path = configTreeSource(tree, root);
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) return PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) return PROJECT_ACTIONS.PROJECT_SKILL_WRITE;
  return path ? configWriteAction(path, root) : PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}

/**
 * The level the role rule gives a person whose role grants `tree`'s write
 * action ({@link configTreeWriteAction}): manage in `/Config/agents`, else write.
 * Every other person with project access reads it.
 */
export function configRoleRuleLevel(tree: string): 'manage' | 'write' {
  return pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
}

/**
 * The level the role rule gives every other person with project access at
 * `tree`: the built-in member, whose role holds neither `tree`'s write
 * action nor `project.file.read` ({@link roleRule}): read in `/Config/agents`, none
 * in `/Config/skills` and `/Config`. A role that reads the workspace's files reads
 * every path; a config grant adds to it.
 */
export function configRoleRuleOthersLevel(tree: string, root: string): 'read' | 'none' {
  return roleRule(() => false, configTreeSource(tree, root) ?? tree, tree, false, root) === 'none' ? 'none' : 'read';
}

/**
 * The project metadata key of the seed marker: `{ version, at }`, the
 * version of the last seed and the time of the first (A2.3).
 */
export const PATH_ACCESS_SEED_KEY = 'path_access_seed';

/**
 * The project metadata key a save writes (`true`) when the config grant
 * upkeep after it failed (projects/config-source/config-grant-upkeep.ts):
 * the next save of the workspace prunes every stale config grant before its
 * own upkeep, then clears it; so does the next seed.
 */
export const PATH_ACCESS_RECONCILE_KEY = 'path_access_reconcile_pending';

/** Whether a save left `metadata`'s workspace to reconcile its config grants ({@link PATH_ACCESS_RECONCILE_KEY}). */
export function pathAccessReconcilePending(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[PATH_ACCESS_RECONCILE_KEY] === true;
}

interface PathAccessSeedMarker {
  /** The config volume version the agents were read at. */
  version: string;
  /** When the seed ran (ISO 8601). */
  at: string;
  /**
   * The seed wrote the general access rows (Drive-style Access Plan A2.12):
   * a person's rule is {@link personRule} from then on ({@link generalAccessOn}).
   * Absent: a seed before general access; the next seed or switch writes them.
   */
  general?: true;
  /** The workspace was created with `path_access` on, so it started with no general access (AD55, {@link pathAccessStartedClosed}). */
  closed?: true;
}

/**
 * Whether the workspace of `metadata` started closed (AD55): names its config
 * declares (skills, commands, tools) are then listed only to whom their file
 * is shared with. A workspace switched on later keeps listing them by role.
 */
export function pathAccessStartedClosed(metadata: unknown): boolean {
  return pathAccessSeedOf(metadata) !== null && ((metadata as Record<string, Record<string, unknown>>)[PATH_ACCESS_SEED_KEY]!.closed === true);
}

/** The seed marker of a project's metadata, or null: the workspace was never seeded. */
export function pathAccessSeedOf(metadata: unknown): PathAccessSeedMarker | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const marker = (metadata as Record<string, unknown>)[PATH_ACCESS_SEED_KEY];
  if (!marker || typeof marker !== 'object') return null;
  const { version, at } = marker as Record<string, unknown>;
  return typeof version === 'string' && typeof at === 'string' ? { version, at } : null;
}

/** An agent's level at each top folder of the tree at the seed (A2.3). */
export interface AgentSeedLevels {
  agents: 'manage' | 'read' | 'none';
  skills: PathLevel;
  config: PathLevel;
}

/**
 * The level an agent starts with at the top of each tree folder: the live
 * agent rule, the automerge term included (design §1 `agentRule`, trap T3: an
 * agent whose change is held today is held after the seed), but for
 * `/Config/agents`. There only an agent that may edit agents starts with a level
 * (decision AD56): manage with `project.agent.write` and automerge, read with
 * `project.agent.write` alone, else none. Every agent reads its own file
 * ({@link agentSeedGrants}). `/Config/skills` write with `project.skill.write` and
 * automerge, read with `project.file.read`, else none; `/Config` the same
 * with `project.file.write`. `may` is IAM's answer for the agent (its list
 * ∩ its ceiling); `automerge` is `agentMayAutomerge`.
 */
export function agentSeedLevels(may: (action: string) => boolean, automerge: boolean): AgentSeedLevels {
  const reads: PathLevel = may(PROJECT_ACTIONS.PROJECT_FILE_READ) ? 'read' : 'none';
  return {
    agents: may(PROJECT_ACTIONS.PROJECT_AGENT_WRITE) ? (automerge ? 'manage' : 'read') : 'none',
    skills: automerge && may(PROJECT_ACTIONS.PROJECT_SKILL_WRITE) ? 'write' : reads,
    config: automerge && may(PROJECT_ACTIONS.PROJECT_FILE_WRITE) ? 'write' : reads,
  };
}

/**
 * The rows that hold one level per area (AD81): `/Config` at the lowest of
 * the three, then each area above it on its own: `/Config/agents`,
 * `/Config/skills`, and the rest of the config on each of `restTrees`
 * ({@link configRestTrees}). A level on `/Config` reaches every path below
 * it, so it never exceeds an area's level, and no area's level reaches
 * another area. PURE.
 */
export function nestedAreaRows(levels: Record<keyof AgentSeedLevels, PathLevel>, restTrees: readonly string[]): Array<{ path: string; level: FolderLevel }> {
  const floor = minLevel(minLevel(levels.agents, levels.skills), levels.config);
  const rows: Array<{ path: string; level: PathLevel }> = [];
  if (floor !== 'none') rows.push({ path: CONFIG_TREE.config, level: floor });
  if (RANK[levels.agents] > RANK[floor]) rows.push({ path: CONFIG_TREE.agents, level: levels.agents });
  if (RANK[levels.skills] > RANK[floor]) rows.push({ path: CONFIG_TREE.skills, level: levels.skills });
  if (RANK[levels.config] > RANK[floor]) for (const path of restTrees) rows.push({ path, level: levels.config });
  return rows as Array<{ path: string; level: FolderLevel }>;
}

/**
 * The config grants that hold an agent's seed levels ({@link nestedAreaRows}
 * over `restTrees`), and read on its own file `ownFile` (AD19, AD56) always:
 * a person who later lowers the agent's folder rows leaves it its own
 * definition. `readOnly` caps every level at read (AD27, a new agent's
 * seed).
 */
export function agentSeedGrants(levels: AgentSeedLevels, ownFile: string, restTrees: readonly string[], readOnly = false): Array<{ path: string; level: FolderLevel }> {
  const cap = (level: PathLevel): PathLevel => (readOnly && RANK[level] > RANK.read ? 'read' : level);
  const capped = { agents: cap(levels.agents), skills: cap(levels.skills), config: cap(levels.config) };
  return [...nestedAreaRows(capped, restTrees), { path: ownFile, level: 'read' }];
}

/** One general access row the seed derives ({@link generalSeedRows}). */
export interface GeneralSeedRow {
  audience: 'workspace' | 'role';
  /** The role whose holders the row reaches; null for the workspace row. */
  roleId: string | null;
  /** An area folder of the tree, or one of the rest's trees ({@link nestedAreaRows}). */
  path: string;
  level: FolderLevel;
}

/**
 * A role's rule at each top folder of the tree, from its actions (decision
 * AD38, AD43): `/Config/agents` manage with `project.agent.write`, else read;
 * `/Config/skills` write with `project.skill.write`, read with `project.file.read`,
 * else none; `/Config` the same with `project.file.write`. A write action
 * without `project.file.read` gives write: write implies read (AD43). The
 * live rule ({@link roleRule}) reads `/Config/skills` and `/Config` only with the
 * read, so a custom role with a write action and no read reads nothing
 * there today. `actions` holds legacy names (iam/role-read.ts).
 */
function generalSeedLevels(actions: ReadonlySet<string>): Record<string, PathLevel> {
  const levels = agentSeedLevels((action) => actions.has(action), true);
  // A person's live rule reads `/Config/agents` with no write action; only an agent starts without it (AD56).
  return { [CONFIG_TREE.agents]: levels.agents === 'none' ? 'read' : levels.agents, [CONFIG_TREE.skills]: levels.skills, [CONFIG_TREE.config]: levels.config };
}

/**
 * The general access rows that hold today's roles (Drive-style Access Plan
 * A2.12, decisions AD40, AD81), nested per area ({@link nestedAreaRows}):
 * - the workspace rows: the built-in project `member` role's rule
 *   (`member`: its actions), where it is above none: read on
 *   `/Config/agents`;
 * - role rows for each role of `roles` (the project `manager` role and
 *   every custom role of the account): the nested rows of the better of
 *   its rule and the workspace's at each area, each where it gives more
 *   than the workspace rows at its path. A row that would not exceed
 *   general is not written.
 * The rule is max-of-OR per path, so a person who holds several roles
 * reaches the best of their rows: their live rule, the AD43 term aside. PURE.
 */
export function generalSeedRows(member: ReadonlySet<string>, roles: readonly { roleId: string; actions: ReadonlySet<string> }[], restTrees: readonly string[]): GeneralSeedRow[] {
  const general = generalSeedLevels(member);
  const areas = (levels: Record<string, PathLevel>): Record<keyof AgentSeedLevels, PathLevel> => ({ agents: levels[CONFIG_TREE.agents]!, skills: levels[CONFIG_TREE.skills]!, config: levels[CONFIG_TREE.config]! });
  const workspace = nestedAreaRows(areas(general), restTrees);
  const rows: GeneralSeedRow[] = workspace.map((r) => ({ audience: 'workspace', roleId: null, ...r }));
  for (const role of roles) {
    // Nest what a holder reaches (the role or the workspace, the better), then keep the rows that give more than the
    // workspace rows there: a role that reads every file is one `/Config` read row, even where the workspace reads too.
    const levels = generalSeedLevels(role.actions);
    const reached: Record<string, PathLevel> = {};
    for (const top of CONFIG_TREE_FOLDERS) reached[top] = maxLevel(levels[top]!, general[top]!);
    for (const r of nestedAreaRows(areas(reached), restTrees)) {
      if (RANK[r.level] > RANK[grantLevel(workspace, r.path)]) rows.push({ audience: 'role', roleId: role.roleId, ...r });
    }
  }
  return rows;
}

/**
 * A person's live rule at each top folder of the tree ({@link roleRule}),
 * from IAM's answers `may` for the three write actions and
 * `project.file.read`: what the seed's dry run compares the stored general
 * access with.
 */
export function liveTopLevels(may: (action: string) => boolean, root: string): Record<string, PathLevel> {
  const fileRead = may(PROJECT_ACTIONS.PROJECT_FILE_READ);
  const out: Record<string, PathLevel> = {};
  for (const top of CONFIG_TREE_FOLDERS) out[top] = roleRule(may, configTreeSource(top, root)!, top, fileRead, root);
  return out;
}

/** The actions {@link liveTopLevels} asks IAM: the three config write actions and `project.file.read`. */
export const LIVE_RULE_ACTIONS: readonly string[] = [
  PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  PROJECT_ACTIONS.PROJECT_FILE_READ,
];

/**
 * The actions that decide a config path today. On a seeded workspace they
 * no longer open or close an agent's paths: its config grants do. The
 * manifest validator warns when an agent's `kortix_permissions` adds one
 * ({@link configPathActionWarning}).
 */
const PATH_DECIDING_ACTIONS: readonly string[] = [
  PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE,
];

/** The warning the manifest validator gives for an agent list that adds a path-deciding action on a seeded workspace. */
export const CONFIG_PATH_ACTION_WARNING = 'this action does not open agent files while Drive-style access is on; share the folder';

/** The path-deciding actions an agent list holds (legacy or workspace spelling), each once; every one for `all`. */
export function pathDecidingActions(permissions: readonly string[] | 'all', normalize: (action: string) => string): string[] {
  if (permissions === 'all') return [...PATH_DECIDING_ACTIONS];
  return [...new Set(permissions.map(normalize).filter((a) => PATH_DECIDING_ACTIONS.includes(a)))];
}

export const ROLE_BY_LEVEL: Record<FolderLevel | 'list', string> = { list: LIST_ROLE, read: 'folder-reader', write: 'folder-writer', manage: 'folder-manager' };

/** How the grant store names a principal kind: an agent is its service account; a general access row's audience is `project` or `role` (AD40). */
export const storedPrincipalType = (type: FolderPrincipalType | ConfigGeneralPrincipalType): 'user' | 'group' | 'service_account' | ConfigGeneralPrincipalType =>
  type === 'agent' ? 'service_account' : type;

/** The principal kinds of a general access row in the grant store (AD40): the whole workspace, or the holders of a role. */
export type ConfigGeneralPrincipalType = 'project' | 'role';

// ─── Config in the Files tree (Drive-style Access Plan A2.1, PR6a) ─────────

/**
 * The area folders of the config tree (AD81): `/Config/agents`,
 * `/Config/skills` and `/Config` itself, most specific first, so
 * {@link configTreeFolderOf} finds a path's area. Each has its own rule
 * term; none can be moved, renamed or deleted in Files. The Files tree
 * lists `/Config` alone at its top ({@link CONFIG_TREE_TOP_FOLDERS}).
 */
export const CONFIG_TREE_FOLDERS: readonly string[] = [CONFIG_TREE.agents, CONFIG_TREE.skills, CONFIG_TREE.config];

/**
 * The config path of tree path `tree` for a root manifest at `root`: the
 * inverse of {@link treePath}. A tree folder answers its config folder
 * (`/Config/workflows` → `workflows`, `/Config/skills/triage` → `skills/triage`,
 * or `config/skills/triage` for `config/kortix.yaml`).
 * Null for a top folder itself and for a tree path no config path maps to:
 * `/Config/agents/<x>` that is not one `<name>.yaml` or `.yml`, `/Config/skills/…`
 * (it is `/Config/skills/…`), `/Config/agents/<n>.yaml` beside the root (it is
 * `/Config/agents/<n>.yaml`), a path that climbs or names no file.
 */
export function configPathOf(tree: string, root: string): string | null {
  if (CONFIG_TREE_FOLDERS.includes(tree)) return null;
  const top = CONFIG_TREE_FOLDERS.find((folder) => tree.startsWith(`${folder}/`));
  if (!top) return null;
  const rest = tree.slice(top.length + 1);
  const candidate = top === CONFIG_TREE.agents ? `${agentFolderOf(root)}/${rest}` : top === CONFIG_TREE.skills ? `${skillsFolderOf(root)}/${rest}` : rest;
  const path = configRelativePath(candidate);
  return path && treePath(path, root) === tree ? path : null;
}

/** The agent folder beside root manifest `root`: `agents`, or `config/agents` for `config/kortix.yaml`. */
function agentFolderOf(root: string): string {
  return `${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`;
}

/**
 * The config path tree path `tree` stands on: a top folder's config folder
 * (`/Config/agents`: the agent folder beside `root`, `/Config/skills`: the skills folder
 * beside it ({@link skillsFolderOf}),
 * `/Config`: `''`, the whole config), else {@link configPathOf}.
 */
export function configTreeSource(tree: string, root: string): string | null {
  if (tree === CONFIG_TREE.agents) return agentFolderOf(root);
  if (tree === CONFIG_TREE.skills) return skillsFolderOf(root);
  if (tree === CONFIG_TREE.config) return '';
  return configPathOf(tree, root);
}

// ─── The write decision with path_access on (Drive-style Access Plan PR4) ─────

/**
 * Decision AD85 holds in a borrowed session (My Kortix) that is its person's
 * alone. One another person reaches ({@link ConfigAccessFacts.othersReach})
 * acts for no one person: its token may still name its creator while another
 * member drives it. It keeps AD26's cap: at `read`, its config saves always
 * become suggestions.
 */
export const REACHED_BORROWED_LEVEL_CAP: Exclude<PathLevel, 'none'> = 'read';

/**
 * Decision AD17 (decided 2026-12-11: the recommended answer). A suggestion (a held change) is
 * accepted by a person with at least this level on every path it changes
 * (a path whose agent permission lines change needs manage anyway, AD13).
 */
export const SUGGESTION_ACCEPT_LEVEL: 'write' | 'manage' = 'write';

/** The agent whose file `tree` is (`/Config/agents/<name>.yaml`), or null. */
export function agentOfTree(tree: string): string | null {
  const prefix = `${CONFIG_TREE.agents}/`;
  if (!tree.startsWith(prefix)) return null;
  const file = tree.slice(prefix.length);
  return AGENT_FILE_NAME.test(file) ? file.replace(/\.ya?ml$/i, '') : null;
}

/** The tree path of agent `name`'s file: `/Config/agents/<name>.yaml`, wherever the root is. */
export function agentTreePath(name: string): string {
  return `${CONFIG_TREE.agents}/${name}.yaml`;
}

export const maxLevel = (a: PathLevel, b: PathLevel): PathLevel => (RANK[a] >= RANK[b] ? a : b);

export const minLevel = (a: PathLevel, b: PathLevel): PathLevel => (RANK[a] <= RANK[b] ? a : b);
