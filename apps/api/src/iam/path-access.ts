/**
 * Path access (Drive-style Access Plan A0.2): the one answer to "what may this
 * principal do at this path", for a workspace's config and for its Files.
 *
 * A request loads the principal's facts once ({@link PathFacts}), and
 * {@link pathLevel} then answers any number of paths with no further read:
 * - config: the write actions IAM grants, of those the request asks
 *   ({@link loadConfigWriteFacts}), and the agent and skill read scope
 *   (built by projects/lib/project-resources.ts);
 * - Files: the folder grants and the subject (`driveSubjectFor`,
 *   drives/service.ts), the `/Project` grant included.
 * The levels: none < read < write < manage.
 *
 * Today's rules, unchanged (this module reads no flag):
 * - Config write: a path in `agents/` needs `project.agent.write`, one in
 *   `skills/` `project.skill.write`, every other config path
 *   `project.file.write` ({@link configWriteAction}); a file named as a
 *   folder takes that folder's action. A remove in `skills/` also needs
 *   write on `agents`: it edits the agents that name the skill
 *   ({@link configWriteTargets}). The folders are beside the root manifest:
 *   for a root in a folder (`config/kortix.yaml`), `config/agents/` needs
 *   `project.agent.write` ({@link configRootRelative}). A fixed folder at
 *   the repository root keeps its action whatever the root.
 * - Config read: a file of an agent or a skill that IAM closes to the
 *   principal is none; every other path is read (the route asked its read
 *   right first). Config has no manage.
 * - Files: the folder rules of drives/folders.ts. An admin manages every
 *   folder but the reserved ones, a grant covers its folder and everything
 *   below it, a person's and a private channel's folder take only their own
 *   grants, and `/Project` takes only the grant Kortix computes
 *   ({@link projectFolderLevelOf} for a person).
 *
 * Out of scope: the sections of the root manifest (change-request-policy.ts,
 * decision AD21). Apply-change exempts the manifest files from the path rule
 * and checks their sections there.
 *
 * The decision points that ask this module: apply-change check 2
 * (projects/config-source/apply-change.ts), the resource denier
 * (projects/lib/project-resources.ts), `folderAccess` (drives/folders.ts)
 * and a person's `/Project` level (drives/project-folder.ts).
 *
 * Config with `path_access` on (Drive-style Access Plan A2.2, parity): facts
 * with an `access` block ({@link ConfigAccessFacts}) answer through the
 * Drive-style resolver. A config path has a tree path ({@link treePath}:
 * `/Config/agents/<n>.yaml`, `/Config/skills/…`, `/Config/…`). Its level is the best of
 * the principal's rule and the config grants that reach it
 * ({@link listConfigGrants}, `object_type = 'config'`, never `folder`). The
 * rule is today's answer: write when IAM grants the path's write action
 * (for an agent: its list ∩ ceiling), manage for an agent file with
 * `project.agent.write`, else read ({@link roleRule}, {@link agentRule}). So
 * with no grant stored, every answer equals today's. Facts without `access`
 * answer by today's rule, unchanged.
 *
 * The write decision with `path_access` on (Drive-style Access Plan A3.1,
 * A3.2, A7.1, A2.4: PR4). The level, not today's check 2 and hold rule,
 * decides between a save and a suggestion ({@link writeLevel},
 * {@link decideWrite}):
 * - every changed path takes its level, an agent file
 *   (`agents/<n>.yaml` beside the root, `/Config/agents/<n>.yaml`) included; a
 *   path under `/Config/agents` asks `project.agent.write` by its tree path
 *   ({@link ruleWriteAction}), also beside a root in a folder;
 * - the root manifest and an imported non-agent file take section rights
 *   ({@link sectionFileLevel}, decision AD29); a change of their bytes
 *   outside the sections it changes (a comment, a quote, the formatting)
 *   also takes the path's level on `/Config`;
 * - an agent file declares exactly its own agent
 *   ({@link agentFileDeclarationIssue}): its level is keyed on its name;
 * - an agent's live rule writes only when it may automerge (T3), and a
 *   borrowed session (My Kortix) saves at its person's own level (AD85,
 *   which superseded AD26's cap at read);
 * - a change to an agent's permission lines (any key but
 *   {@link AGENT_CONTENT_KEYS} and {@link AGENT_WRITE_KEYS}) needs manage on
 *   that agent file (AD13, {@link agentPermissionLinesChanged}); write
 *   changes the skills list (M4), and a change that gives an agent a skill, a
 *   prompt file, a tool, an extension or a command also needs read on its
 *   file, at any level (AD39, {@link readsAdded}, {@link unreadTree});
 * - agent X writes agent file B only when X holds at least B: B's grant at
 *   the base adds nothing X lacks (`findGrantEscalation`), and X holds B's
 *   level on every config path B has a grant on (AD20, AD28,
 *   {@link agentHoldsAgent}); else X's level there is read;
 * - a person's suggestion stores what accepting it asks
 *   ({@link SuggestionRequirements}: at least {@link SUGGESTION_ACCEPT_LEVEL}
 *   and the need of each changed path, each section action, the agents and
 *   skills whose files it writes, read on each skill it adds to an agent's
 *   list); its read and its merge test those
 *   ({@link requirementShortfall}). Only a person accepts one
 *   ({@link mayAcceptSuggestion}, AD17).
 * A route's config write gate asks {@link configRouteGateActions} and
 * {@link routeReadLevel}: with the flag on, read on the target is enough to
 * suggest; the save decides.
 *
 * Reads with `path_access` on (A4.1): the read scope
 * (projects/lib/project-resources.ts) asks {@link configAccessLevel} with its
 * `hidden` test (the usable agents and skills) and the config grants. A path
 * is none, and answers 404 naming no path, where the scope hides it and no
 * grant opens it; with no grant stored, exactly where it hides it today.
 *
 * Stored general access (Drive-style Access Plan A2.12, decisions AD38, AD40,
 * AD43). Once the switch has written it ({@link generalAccessOn}: `path_access`
 * on and the seed marker's `general`), a person's rule is no longer their
 * role's: it is {@link personRule}, the general access stored on the config
 * paths ({@link GeneralAccessRow}: a config grant to the whole workspace, or
 * to the holders of a role). A workspace owner or admin manages every config
 * path. A borrowed session takes its person's general access (AD85: no cap).
 * An agent and a service account keep their live rule
 * ({@link GENERAL_ACCESS_KINDS}). The general rows stand in the rule's slot:
 * the read scope's `hidden` narrows them, and a config grant still opens a
 * hidden path. Without the marker every answer is the live rule's, as above.
 */
// Re-export facade: existing importers and mocks keep this path.
export { CONFIG_PATH_ACTION_WARNING, CONFIG_TREE, CONFIG_TREE_FOLDERS, CONFIG_TREE_ROOT, GIT_NEEDS_MANAGE_CODE, GIT_NEEDS_MANAGE_MESSAGE, LIVE_RULE_ACTIONS, NO_CONFIG_WRITES, PATH_ACCESS_RECONCILE_KEY, PATH_ACCESS_SEED_KEY, PROJECT_FOLDER_ACTIONS, SUGGESTION_ACCEPT_LEVEL, agentOfTree, agentRule, agentSeedGrants, agentSeedLevels, agentTreePath, configAccessLevel, configPathOf, configPrincipalKind, configPrincipalKindOf, configRoleRuleLevel, configRoleRuleOthersLevel, configShareLevel, configTreeSource, configTreeWriteAction, configWriteAction, configWriteTargets, curatedMemoryRights, fileReadRefusal, gateReadLevel, gateReadsUnder, generalAccessFor, generalAccessOn, generalReadsEveryTop, generalSeedRows, grantLevel, grantWithinAgentRules, grantWithinScope, isConfigTreePath, levelTreeOf, levelTreePath, levelTreeSources, listedTreePath, liveTopLevels, mayUseWorkspaceGit, mayWriteConfigPath, nestedAreaRows, ownLevelTreePath, pathAccessGeneralOf, pathAccessListOf, pathAccessReconcilePending, pathAccessSeedOf, pathAccessStartedClosed, pathDecidingActions, pathLevel, pathLevelAtLeast, personRule, projectFolderAudienceLevel, projectFolderLevelOf, roleRule, roleRuleReadsEveryTop, sessionProjectFolderLevelsOf, skillsFolderOf, treePath } from './path-level';
export type { AgentSeedLevels, ConfigAccessFacts, ConfigGeneralPrincipalType, ConfigPathFacts, ConfigWriteAction, GeneralAccess, GeneralAccessRow, GeneralListRow, GeneralSeedRow, PathFacts, PathLevel, ShownGeneralRow } from './path-level';
export { configGrantsOf, configLevelReads, listConfigGrants, listConfigRows, listGeneralAccess, loadConfigPrincipal, loadConfigWriteFacts, loadRootAccessFacts, managesRootByRole, personAgentFileLevel, removeConfigGrant, setConfigGrant, withConfigGrantLock } from './config-grant-store';
export type { ConfigGrantRow } from './config-grant-store';
export { AGENT_CONTENT_KEYS, AGENT_WRITE_KEYS, REGISTERED_FILE, SKILL_NOT_READABLE, agentFileDeclarationIssue, agentPermissionLinesChanged, fileAgents, opensNothing, readsAdded, skillTreePath, treeLevel, treeReadLevel, treeWriteAction, writeLevel } from './manifest-access';
export type { ReadAdded, WriteLevelFacts } from './manifest-access';
export { joinRequirements, loadSuggestionAccepter, readRequirements, requirementShortfall, skillIdsOfTree, treeClosedFor, unreadTree } from './suggestion-access';
export type { SuggestionAccepter, SuggestionRequirements } from './suggestion-access';

import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { AGENT_FILES_DIR, RESOURCE_COLLECTIONS, RESOURCE_FILE_FOLDERS } from '@kortix/manifest-schema';
import type { AgentGrant } from '@kortix/db';
import type { ConfigFolder } from '../shared/config-folders';
import { pathWithinFolder } from '../drives/folders';
import type { FolderGrant } from '../drives/folders';
import { PROJECT_ACTIONS } from './actions';
import { findGrantEscalation } from './grant-escalation';
import { CONFIG_FOLDER_WRITE, CONFIG_TREE, CONFIG_TREE_FOLDERS, CONFIG_TREE_ROOT, NO_CONFIG_WRITES, RANK, REACHED_BORROWED_LEVEL_CAP, agentRule, configRootDir, configTreeSource, generalOf, grantLevel, grantWithinAgentRules, grantWithinScope, levelAction, maxLevel, pathLevelAtLeast, personRule, roleRule, ruleLevel, treePath } from './path-level';
import type { ConfigAccessFacts, ConfigMay, ConfigPrincipalKind, ConfigWriteAction, GeneralAccess, PathLevel } from './path-level';

/** The folders the Files tree lists at its top for the config while `path_access` is on (AD81): `/Config`. */
export const CONFIG_TREE_TOP_FOLDERS: readonly string[] = [CONFIG_TREE.config];

/**
 * The trees that hold the level of the rest of the config (decision AD81):
 * every path of `/Config` outside `/Config/agents` and `/Config/skills`. A
 * seed that gives `/Config` a level below the rest's writes the rest's level
 * on each of these, so it does not reach the agent and skills folders below
 * `/Config`: the root manifest, the fixed folders of
 * {@link CONFIG_FOLDER_WRITE} with the files route's action (present or
 * not, so one made later takes it), and each top entry of the repository
 * in `topEntries` (projects/config-volume `listConfigTopEntries`, a root at the top only)
 * but the agent and skills folders. An entry made at the top later takes
 * `/Config`'s level, as a new file in a Drive folder does: share it to open
 * it wider. PURE.
 */
export function configRestTrees(root: string, topEntries: readonly string[] = []): string[] {
  const dir = configRootDir(root);
  // AD91: and the folder of each resource collection (`app-configs`, `environments`, `extensions`; the others are fixed
  // folders), so the first entry made there later takes the level the root manifest had for it.
  const fixed = (Object.keys(CONFIG_FOLDER_WRITE) as ConfigFolder[]).filter((folder) => CONFIG_FOLDER_WRITE[folder] === PROJECT_ACTIONS.PROJECT_FILE_WRITE);
  const folders = [...new Set<string>([...fixed, ...RESOURCE_COLLECTIONS.map((key) => RESOURCE_FILE_FOLDERS[key])])];
  const entries = dir === '' ? topEntries.filter((name) => name !== AGENT_FILES_DIR && name !== 'skills') : [];
  return [...new Set([treePath(root, root), ...folders.map((folder) => `${CONFIG_TREE.config}/${dir}${folder}`), ...entries.map((name) => `${CONFIG_TREE.config}/${name}`)])];
}

/**
 * Whether a role's general access row may stand on tree path `tree`
 * (AD40, AD81): an area folder ({@link CONFIG_TREE_FOLDERS}) or an entry
 * directly in `/Config`, where the seed writes the rest's level
 * ({@link configRestTrees}). The workspace's row stands on any path.
 */
export function isGeneralRoleTree(tree: string): boolean {
  if (CONFIG_TREE_FOLDERS.includes(tree)) return true;
  const rest = tree.startsWith(`${CONFIG_TREE.config}/`) ? tree.slice(CONFIG_TREE.config.length + 1) : '';
  return rest !== '' && !rest.includes('/');
}

/**
 * The tree path whose level stands for area `top` of {@link CONFIG_TREE_FOLDERS}
 * for root manifest `root`: the area itself, except `/Config`, whose rest
 * takes the root manifest's level (a seed writes the rest's level there and
 * on {@link configRestTrees}, not on `/Config`, AD81).
 */
export function configAreaProbe(top: string, root: string): string {
  return top === CONFIG_TREE.config ? treePath(root, root) : top;
}

/** The top folder of the config tree that holds Files path `path` (exact case), or null: the path is the Drive's. */
export function configTreeFolderOf(path: string): string | null {
  return CONFIG_TREE_FOLDERS.find((folder) => pathWithinFolder(path, folder)) ?? null;
}

/**
 * The config write actions IAM grants the principal of a Files tree request:
 * asks (`ask`) each action that writes `/Config/agents`, `/Config/skills` or `/Config`
 * once, at once. The tree's level reads them as `ConfigPathFacts.writes`.
 */
export async function loadConfigTreeWrites(ask: (action: ConfigWriteAction) => Promise<boolean>): Promise<ReadonlySet<string>> {
  const actions = [...new Set(Object.values(CONFIG_FOLDER_WRITE))];
  const held = await Promise.all(actions.map(ask));
  return new Set<string>(actions.filter((_, i) => held[i]));
}

/**
 * The config write actions a read counts at the caller's level: the Files
 * tree's (projects/config-tree.ts) and every history read's in view mode
 * (projects/lib/workspace-git-access.ts `viewHistoryHides`). IAM's
 * ({@link loadConfigTreeWrites}), but none without `project.file.read`
 * (`fileRead`): every raw config write asks the read first, and `/Config/skills` and
 * `/Config` read only with it. A config grant still opens its path. No query
 * without the read.
 */
export async function configReadWrites(fileRead: boolean, ask: (action: ConfigWriteAction) => Promise<boolean>): Promise<ReadonlySet<string>> {
  return fileRead ? loadConfigTreeWrites(ask) : NO_CONFIG_WRITES;
}

/**
 * The level at an area folder of the config tree (`/Config/agents`,
 * `/Config/skills`, `/Config`, the root too: {@link rootLevel} joins it): the principal's rule ({@link roleRule}, {@link agentRule}) at
 * the config folder it stands on ({@link configTreeSource}), with the
 * write actions `writes` and the read term `access.fileRead`, and the config
 * grants on it, capped by the key scope ({@link grantWithinScope}). A seeded
 * agent takes its grants only (A2.3). The read scope never hides a top folder: it hides an agent's
 * file or a skill's folder below one. A path below a top folder takes the
 * read scope's level (projects/lib/project-resources.ts `configTreeLevels`).
 */
export function configTreeTopLevel(top: string, writes: ReadonlySet<string>, access: ConfigAccessFacts): PathLevel {
  if (!CONFIG_TREE_FOLDERS.includes(top)) return 'none';
  const folder = configTreeSource(top, access.root)!;
  const may: ConfigMay = (action) => writes.has(action);
  const fileRead = access.fileRead ?? true;
  const action = levelAction(folder, top, access.root);
  const granted = grantWithinAgentRules(grantWithinScope(grantLevel(access.grants, top), top, action, access.keyScopes, access.fileRead), top, access.kind, access.fileRead);
  // Grants only, once seeded (Q5), as below a top folder ({@link configAccessLevel}). Stored general access: the person's rule.
  const level = ruleLevel({
    tree: top,
    action,
    seeded: access.kind === 'agent' && access.seeded === true,
    general: generalOf(access),
    keyScopes: access.keyScopes,
    fileRead: access.fileRead,
    live: () => (access.kind === 'agent' ? agentRule(may, folder, top, fileRead, access.root) : roleRule(may, folder, top, fileRead, access.root)),
    granted,
  });
  if (top !== CONFIG_TREE_ROOT) return level;
  // `/Config` is the root too (AD81): an owner or an admin manages it, as {@link rootLevel} answers, inside the key scope.
  const owner = access.ownerOrAdmin === true && (access.kind === 'person' || access.kind === 'service_account');
  return owner ? maxLevel(level, grantWithinScope('manage', top, action, access.keyScopes, access.fileRead)) : level;
}

/**
 * Decision AD37 (decided 2026-12-11: the Drive shared-drive rule, as Files
 * applies it to a shared folder, drives/routes.ts). A change that removes a
 * config path whose removal clears a config grant of another principal (a
 * person, a team, another agent; config-grant-upkeep.ts `clearedTreePaths`:
 * the removed file, and a skill folder whose last file goes) needs manage
 * there: the level that changes who has access. A workspace owner or admin
 * counts as manage, as for a share (projects/config-share.ts `mayShare`).
 * The remover's own grants, and a removed agent's own grants, name no other
 * principal. From write the change is held as a suggestion, like any path
 * below its need (AD2), and a merge of it needs manage too; the grants go
 * only when the removal lands. False: a removal needs write.
 */
export const REMOVAL_OF_SHARED_NEEDS_MANAGE = true;

/**
 * Decision AD46 (default taken 2026-12-12, follows AD37; Drive-style Access
 * Plan A2.12, AD40): a stored general access row counts for AD37 as a grant
 * of another principal. A row below a top folder goes when its path goes, as a grant
 * there does (config-source/config-grant-upkeep.ts), and it reaches other
 * people: everyone in the workspace, or a role's holders. True (fail
 * closed): a removal that clears such a row needs manage there, as for
 * another person's grant; from write the change is held. A top folder's row
 * never goes, so it never asks. False: a writer through the row removes the
 * path, and the row goes with it.
 */
export const GENERAL_ROW_REMOVAL_NEEDS_MANAGE = true;

/**
 * Decision AD17: whether a caller may accept a person's suggestion: a person
 * (`person`: a session token, or a personal access token) that no session
 * binds. A session (an agent, My Kortix), a service account and a bot key
 * never do.
 */
export function mayAcceptSuggestion(caller: { person: boolean; session: boolean }): boolean {
  return caller.person && !caller.session;
}

/**
 * Decision AD29 (decided 2026-12-11: the recommended answer). The root manifest
 * (`kortix.yaml`) and a file it imports at both sides that is no agent file
 * take section rights (check 3); the `/Config` level gates their write only
 * when the change edits bytes outside the sections it changes
 * (`bytesOutsideSectionsChanged`, change-request-policy.ts). This is the level such a file has before its sections are
 * checked: a person's and a service account's is write (the sections
 * decide); an agent's live rule writes only when it may automerge (T3:
 * without it, every agent held today would save a root section directly);
 * a borrowed session's is its person's, write (AD85: My Kortix acts as its
 * person), and read while another person reaches it
 * ({@link REACHED_BORROWED_LEVEL_CAP}). Another answer: the path's
 * {@link writeLevel} here.
 *
 * A seeded agent (`path_access` on, A3.3): its level at the file, from its
 * config grants (`seededLevel`), not the automerge flag. Write on `/Config`
 * saves a section directly; read holds the change for a person (write =
 * direct, read = change request). The seed gave write where automerge did.
 */
export function sectionFileLevel(kind: ConfigPrincipalKind, automerge: boolean, seededLevel: PathLevel | null = null, othersReach = false): PathLevel {
  if (kind === 'borrowed' && othersReach) return REACHED_BORROWED_LEVEL_CAP;
  if (kind === 'agent') return seededLevel ?? (automerge ? 'write' : 'read');
  return 'write';
}

/** One path of a change and the level its change needs: write, or manage (AD13: an agent file whose permission lines change). */
export interface WriteNeed {
  path: string;
  need: 'write' | 'manage';
  /** AD37: manage because the removal clears another principal's config grant ({@link REMOVAL_OF_SHARED_NEEDS_MANAGE}). */
  shared?: boolean;
  /** AD73: the change starts or stops declaring the agent or the skill of this file, and leaves the file. */
  declares?: boolean;
}

/** The first path below what its change needs, with that level; null: every path may be saved. */
export interface WriteShortfall {
  path: string;
  tree: string;
  need: 'write' | 'manage';
  level: PathLevel;
}

/**
 * The write decision (A3.1): every changed path at the level its change
 * needs, in the change's order. Null: the paths may be saved (checks 3 to 5
 * still run). Else the first path below its need: the change becomes a
 * suggestion (held whole, AD8), or 403 where nothing can be held or the
 * level is none. `floor`: a held change's merge needs at least
 * {@link SUGGESTION_ACCEPT_LEVEL} (AD17).
 */
export function decideWrite(
  needs: readonly WriteNeed[],
  levelOf: (path: string) => PathLevel,
  treeOf: (path: string) => string,
  floor: 'write' | 'manage' = 'write',
): WriteShortfall | null {
  for (const { path, need } of needs) {
    const required = RANK[floor] > RANK[need] ? floor : need;
    const level = levelOf(path);
    if (!pathLevelAtLeast(level, required)) return { path, tree: treeOf(path), need: required, level };
  }
  return null;
}

/**
 * AD20 with AD28: whether agent `writer` holds at least agent `target`, so
 * its write of `target`'s file counts as write. `target`'s grant at the base
 * adds nothing the writer lacks (`findGrantEscalation` from no grant to that
 * one; T17: not `holdsEveryGrant`, which asks for every grant), and the
 * writer's level ({@link treeLevel}) is at least `target`'s on every config
 * path `target` has a config grant on.
 * A target with no grant at the base (a new agent) adds nothing.
 */
export async function agentHoldsAgent(input: {
  writer: AgentGrant;
  writerMayPerform: (action: string) => Promise<boolean>;
  target: { name: string; grant: AgentGrant | undefined; configGrants: readonly Pick<FolderGrant, 'path' | 'level'>[] };
  writerLevel: (tree: string) => PathLevel;
}): Promise<boolean> {
  const { target } = input;
  if (target.grant) {
    const escalation = await findGrantEscalation({
      writer: input.writer,
      writerMayPerform: input.writerMayPerform,
      allPermissions: AGENT_DEFAULT_CEILING,
      before: new Map(),
      after: new Map([[target.name, target.grant]]),
    });
    if (escalation) return false;
  }
  return target.configGrants.every((g) => pathLevelAtLeast(input.writerLevel(g.path), g.level));
}

// ─── Route write gates with path_access on (PR4) ─────────────────────────────

/** A config route's write gate: what it writes. */
export type ConfigRouteGate =
  /** `PUT /agents/:name/config|scope`, `POST /secrets/:id/grant`: an agent's file. */
  | 'agent'
  /** `POST /skills`: a skill folder. */
  | 'skill'
  /** `POST /skills/remove`: a skill folder, and the agents that name it. */
  | 'skill_remove'
  /** `PUT /files/content`: one file (a config file where the config volume serves the workspace). */
  | 'file';

/** The actions each route gate asserts, in its order: the gate with `path_access` off, unchanged. */
const ROUTE_GATE_ACTIONS: Record<ConfigRouteGate, readonly string[]> = {
  agent: [PROJECT_ACTIONS.PROJECT_AGENT_WRITE],
  skill: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE],
  skill_remove: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE, PROJECT_ACTIONS.PROJECT_AGENT_WRITE],
  file: [PROJECT_ACTIONS.PROJECT_FILE_WRITE, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH],
};

/** The actions route gate `gate` asserts today, in order. */
export function configRouteGateActions(gate: ConfigRouteGate): readonly string[] {
  return ROUTE_GATE_ACTIONS[gate];
}

/**
 * The action whose holder manages every agent file (the role rule's manage
 * term at `/Config/agents`): what a write of an agent's permission lines outside its
 * file asks (the connector access route, AD13). A config grant does not
 * open that route: it never reads the project, so `path_access` is not known there.
 */
export const AGENT_FILE_MANAGE_ACTION = PROJECT_ACTIONS.PROJECT_AGENT_WRITE;

/**
 * The action an operation that writes one agent's file declares as its
 * `x-kortix-action` (`agents.scope.set`, `agents.grants.add`,
 * `secrets.grant`): the agent rule gate checks it against the calling
 * agent's list, and the operation catalog names it. It decides no path: the
 * handler asks route gate `agent` ({@link configRouteGateActions}, the level
 * with `path_access` on) and the save decides between a save and a
 * suggestion.
 */
export const AGENT_FILE_WRITE_OPERATION_ACTION = PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
/** The declared action (`x-kortix-action`) of a knowledge document write. The config write gate decides the access. */
export const KNOWLEDGE_WRITE_OPERATION_ACTION = PROJECT_ACTIONS.PROJECT_FILE_WRITE;

/**
 * The level a route gate reads at `tree` with `path_access` on (PR4): read
 * when the principal's rule reads that folder (`/Config/agents`: every member, by
 * `project.read`, which the route's project load asked; `/Config/skills` and
 * `/Config`: `project.file.read`, `readsFiles`), else the best config grant
 * that reaches it, else none. Read or more: the caller may suggest; the save
 * decides between a save and a suggestion. With stored general access
 * (`general`, A2.12) the person's general rows stand for the rule, and
 * `readsFiles` is not asked.
 */
export function routeReadLevel(tree: string, readsFiles: boolean, grants: readonly Pick<FolderGrant, 'path' | 'level'>[], general?: GeneralAccess): PathLevel {
  const rule: PathLevel = general ? personRule(tree, general) : pathWithinFolder(tree, CONFIG_TREE.agents) || readsFiles ? 'read' : 'none';
  return maxLevel(rule, grantLevel(grants, tree));
}

/** The general access of a loaded principal when it decides the rule ({@link GENERAL_ACCESS_KINDS}), else undefined: the live rule. */
export function generalAccessOf(access: { kind: ConfigPrincipalKind; general?: GeneralAccess }): GeneralAccess | undefined {
  return generalOf(access) ?? undefined;
}

/** The action a config write refusal is denied as when it names none: the files route's, `project.file.write`. */
export function refusalActionOf(action: string | undefined): string {
  return action ?? PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}
