/**
 * The workspace's config in its Files tree (Drive-style Access Plan A2.1,
 * PR6a; decision AD81). While `path_access` is on AND the config volume
 * serves the workspace, the Files tree (drives/routes.ts) has one top folder
 * over the config volume's head, `/Config`, path for path: `kortix.yaml` is
 * `/Config/kortix.yaml`, an agent `/Config/agents/<name>.yaml`, a skill
 * `/Config/skills/<slug>/`. Its areas `/Config/agents` and `/Config/skills`
 * keep their own rule terms. A Files path maps to a config path through `treePath` and its
 * inverse `configPathOf` (iam/path-access.ts). Flag off, or a workspace git
 * serves: {@link loadConfigTree} answers null with no query, and the Files
 * tree is today's.
 *
 * Who sees what: one read rule with the raw config file routes. A path a
 * config path maps to takes the read scope's level at the head
 * (projects/lib/project-resources.ts `configTreeLevels`): the principal's
 * rule (`roleRule` / `agentRule`, with IAM's config write actions and its
 * `project.file.read` answer as `fileRead`) where the scope does not hide
 * the path (the file of an agent, or the folder of a skill, IAM closes to
 * the principal), and the config grants that reach it, at its level tree
 * path (`levelTreePath`: an agent's prompt at its agent file). Once the
 * workspace is seeded (`path_access_seed`), an agent has no rule: its config
 * grants decide (Q5). A top folder takes
 * the rule at its config folder and its grants (`configTreeTopLevel`). A path
 * at level none is absent from a listing and answers 404, naming nothing:
 * where a raw file route answers 404 too. IAM's answers are the raw routes'
 * (`projectCapabilityAllowed`, with an agent session's repository gate), and
 * no write action counts without `project.file.read`: `/Config/skills` and
 * `/Config` read only with it, unless a config grant opens the path.
 * Without `project.file.read` a listing and a read show only a path a level
 * opens (`levelOpensPath`, config-source/config-paths.ts: a config path of
 * the served manifest), the raw routes' and history's own test: a file of
 * the config volume the manifest does not name (`docs/open.md`) is
 * `/Project`'s and absent here. A write follows the same test: a save, a
 * delete or a move of such a path, or a move onto one, answers 404 as its
 * read does, whatever the caller's level, and the write path never sees
 * it. An
 * agent session without repository access sees no config folder; a request
 * into one gets the raw routes' 403 `session_repository_access_denied`.
 *
 * Reads: a listing lists the head's files once (at most
 * `CONFIG_LIST_MAX_PAGES` pages); a read serves the head's bytes. The head
 * is the one this request read ({@link ConfigTree.head}).
 *
 * Writes (a file saved whole, a delete, a rename or a move inside the config
 * tree) go through the one write path as the caller (`submitConfigChange` →
 * `applyConfigChange`): it saves (200 with the new version), holds an agent
 * session's change for a person (202, its body unchanged), or refuses (its
 * refusal unchanged). The write path asks the caller's write scope, as
 * `POST /config/changes` asks it: a path the scope hides (an agent's or a
 * skill's IAM closes) opens to a write only with a config grant at write or
 * above. Before any of it, a write is refused exactly where that route
 * refuses it, with its status and body: its read right (the route asks it)
 * and a person's direct save without `project.gitops.push`
 * ({@link configTreeWriter}). The base is the head this request read, or the version the caller
 * names (`If-Match`). A version's message names no path: a reader of the
 * versions may not see every path.
 */
import { CONFIG_CHANGE_MAX_BYTES, CONFIG_CHANGE_MAX_PATHS, CONFIG_FILE_NOT_TEXT_CODE, type ConfigChangeRefused } from '@kortix/api-contract';
import type { AgentGrant } from '@kortix/db';
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import { pathWithinFolder } from '../drives/folders';
import { DriveStorageError } from '../drives/volumes';
import { resolveFeatureFlag } from '../feature-flags/registry';
import type { Actor } from '../iam/actor';
import {
  CONFIG_TREE,
  CONFIG_TREE_FOLDERS,
  configAreaProbe,
  configPathOf,
  configTreeSource,
  configTreeTopLevel,
  configReadWrites,
  generalAccessOn,
  listedTreePath,
  loadConfigPrincipal,
  managesRootByRole,
  pathAccessSeedOf,
  treePath,
  type ConfigAccessFacts,
  type ConfigWriteAction,
  type PathLevel,
} from '../iam/path-access';
import { isContentPath, levelOpensPath, type ConfigPathRules } from './config-source/config-paths';
import { CONFIG_LIST_MAX_PAGES, configFileExistsAt, readConfigFileBytes, readConfigTree, statConfigPath, type ConfigVolume } from './config-volume';
import {
  directApplyRefusal,
  storageRefusal,
  submitConfigChange,
  versionReadRefusal,
  type ConfigWriteAnswer,
  type ConfigWriter,
  type ScopeAt,
} from './config-versions/service';
import { volumeReadUnavailable } from './config-source/volume';
import { isRepoFileNotFoundError } from './git/files';
import { configHoldRule } from './lib/config-save';
import { levelReadRules } from './lib/config-volume-head';
import { servedConfigVolume } from './lib/config-volume-files';
import { configTreeLevels, type ConfigTreeLevels, resourceDeniersAtVersions, type ResourceDenier } from './lib/project-resources';
import type { ProjectRow } from './lib/serializers';

/** One workspace's config tree for one request, at the head it read. */
export interface ConfigTree {
  row: ProjectRow;
  actor: Actor;
  cv: ConfigVolume;
  /** The config version every listing and read of the request reads, and a write's base unless the caller names one. */
  head: string;
  /** The caller's principal, its config grants, the root manifest and IAM's `project.file.read` answer (`fileRead`). */
  access: ConfigAccessFacts;
  /** The config write actions IAM grants the caller (`configReadWrites`); none without `project.file.read`. */
  writes: ReadonlySet<string>;
  /** False for an agent session whose workspace has no repository access: it sees no config folder. */
  repository: boolean;
  /** The read scope's level at a config path of the head (`configTreeLevels`), and its hidden test (`level.hidden`). */
  level: ConfigTreeLevels;
  /**
   * Without `project.file.read`: the rules of the paths a level opens
   * (`levelOpensPath`, the served manifest's); a listing and a read show no
   * other file. Null with `project.file.read`: every file of the head but
   * workspace content.
   */
  opens: ConfigPathRules | null;
  /**
   * Decision AD82: the rules of the paths a level opens, whatever IAM's file
   * read, read when a "Can list" row reaches the caller: a listing at "Can
   * list" names only such a path ({@link configTreeListed}). Null: no row
   * reaches the caller.
   */
  listRules: ConfigPathRules | null;
  /** The workspace's `config_one_tree` (One Tree Plan P1): app source is in the tree, and only `memory/` is content. */
  oneTree: boolean;
}

/** Who asks, as the route reads it. */
export interface ConfigTreeCaller {
  /** The request's actor (`loadProjectForUser`): a service account bearer stays a service account. */
  actor: Actor;
  /** Whether the caller holds `project.file.read` as the raw config file routes ask it (a session also needs its repository access). */
  fileRead: () => Promise<boolean>;
  /** Whether IAM grants a config write action, as the raw routes ask it (`projectCapabilityAllowed`: `project.file.write` needs a session's repository access). */
  may: (action: ConfigWriteAction) => Promise<boolean>;
  /** False for an agent session whose workspace has no repository access (`agentSessionWorkspaceAllowsRepository`); true for any other caller. */
  repository: () => Promise<boolean>;
}

/** One entry of a config tree listing, in the shape of a Files entry. */
export interface ConfigTreeEntry {
  path: string;
  name: string;
  type: 'file' | 'dir';
  size: number;
  /** The config volume names no time per file. */
  mtime: number;
  /** `list` (AD82): a general access row at "Can list" shows the name, and the level is none. */
  access: PathLevel | 'list';
}

/** A refusal of the config tree itself, before the write path: the route answers it as Files answers its own. */
export interface ConfigTreeRefusal {
  status: 400 | 403 | 404 | 409 | 422;
  message: string;
  code?: string;
}

/** A write's answer: the tree's own refusal, or the write path's answer, unchanged. */
export type ConfigTreeWrite = { ok: false; refusal: ConfigTreeRefusal } | { ok: true; answer: ConfigWriteAnswer };

/** A Files path that names no config file (an area folder itself, `/Config/memory/…`, `/Config/apps/…`): 400 with this code. */
export const CONFIG_TREE_PATH_INVALID_CODE = 'config_tree_path_invalid';

const refuse = (status: ConfigTreeRefusal['status'], message: string, code?: string): ConfigTreeWrite => ({ ok: false, refusal: { status, message, ...(code ? { code } : {}) } });
const notFound = () => refuse(404, 'File or folder not found');
const pathInvalid = (path: string, oneTree: boolean) =>
  refuse(
    400,
    oneTree
      ? `${path} is no file of /Config. /Config holds the repository path for path (an app is /Config/apps/<name>/, an agent /Config/agents/<name>.yaml); memory/ is the folder /Memory.`
      : `${path} is no config file. /Config holds the config path for path (an agent is /Config/agents/<name>.yaml, a skill /Config/skills/<slug>/); memory/ and apps/ are in /Project.`,
    CONFIG_TREE_PATH_INVALID_CODE,
  );

/**
 * The config tree of `row` for `caller`, or null: `path_access` is off (read
 * from the row, no query) or the config volume does not serve the workspace.
 * Loads the caller's facts once: `project.file.read`, the three config write
 * actions, the principal and the config grants that reach it, and the read
 * scope at the head (the agents and skills IAM closes).
 */
export async function loadConfigTree(row: ProjectRow, caller: ConfigTreeCaller): Promise<ConfigTree | null> {
  const cv = await configTreeVolume(row);
  if (!cv?.head) return null;
  const projectId = row.projectId;
  const [fileRead, repository, principal] = await Promise.all([caller.fileRead(), caller.repository(), loadConfigPrincipal(caller.actor, projectId, { general: generalAccessOn(row.metadata) })]);
  // Without `project.file.read` no write action counts (`configReadWrites`); a config grant still opens its path.
  const writes = await configReadWrites(fileRead, caller.may);
  // The root manifest as the read scope names it (`readAccessOf`), so both trees map the same paths. A seeded
  // workspace (A2.3): an agent's level is its config grants only (Q5).
  // An owner or an admin manages `/Config`, the root (AD81, `rootLevel`): one role read, for a person or a service account only.
  const ownerOrAdmin = await managesRootByRole(caller.actor, projectId, principal.kind);
  const access: ConfigAccessFacts = { ...principal, root: row.manifestPath ?? MANIFEST_FILENAME, fileRead, seeded: pathAccessSeedOf(row.metadata) !== null, ownerOrAdmin, ...(resolveFeatureFlag(row.metadata, 'config_one_tree') ? { oneTree: true } : {}) };
  // Without `project.file.read` a level opens config paths only (`levelOpensPath`), as the raw file routes and history decide it.
  const opens = fileRead ? null : await levelReadRules(row);
  const listRules = access.listed?.length ? (opens ?? (await levelReadRules(row))) : null;
  const level = await configTreeLevels({ actor: caller.actor, projectId, row, access, ...(opens ? { opens } : {}) }, cv.head);
  const oneTree = resolveFeatureFlag(row.metadata, 'config_one_tree');
  return { row, actor: caller.actor, cv, head: cv.head, access, writes, repository, level, opens, listRules, oneTree };
}

/** The config volume the Files tree shows, or null: `path_access` is off (read from the row, no query) or the volume does not serve `row`. */
async function configTreeVolume(row: ProjectRow): Promise<ConfigVolume | null> {
  if (!resolveFeatureFlag(row.metadata, 'path_access')) return null;
  const cv = await servedConfigVolume(row);
  return cv?.head ? cv : null;
}

/** Whether the Files tree shows the config of `row` ({@link configTreeVolume}): what the Drive's reserved names and cross-tree moves ask. */
export async function configTreeShown(row: ProjectRow): Promise<boolean> {
  return (await configTreeVolume(row)) !== null;
}

/**
 * The caller's level at tree path `path`: an area folder's (`configTreeTopLevel`),
 * else the read scope's at the config path it maps to; none where none maps.
 */
export function configTreeAccess(tree: ConfigTree, path: string): PathLevel {
  if (CONFIG_TREE_FOLDERS.includes(path)) return configTreeTopLevel(path, tree.writes, tree.access);
  const configPath = configPathOf(path, tree.access.root);
  return configPath ? tree.level(configPath, tree.writes) : 'none';
}

/**
 * Decision AD82: the caller sees tree path `path` by name only: its level is
 * none, a general access row at "Can list" that reaches the caller covers it
 * (`listedTreePath`), the read scope does not hide it (AD45: an agent or a
 * skill IAM closes stays unnamed), and a level opens its config path
 * (`levelOpensPath`, {@link ConfigTree.listRules}), whatever IAM's file read:
 * a file no config path names and workspace content are never listed. A read
 * of it answers 403 with the access request.
 */
export function configTreeListed(tree: ConfigTree, path: string): boolean {
  if (!tree.access.listed?.length || configTreeAccess(tree, path) !== 'none' || !listedTreePath(path, tree.access)) return false;
  if (CONFIG_TREE_FOLDERS.includes(path)) return true;
  const configPath = configPathOf(path, tree.access.root);
  return !!configPath && !!tree.listRules && !tree.level.hidden(configPath) && levelOpensPath(configPath, tree.listRules);
}

/**
 * Decision AD82 for a read or a save of file `path`: {@link configTreeListed},
 * and the head holds a file there. A free name and a name the read scope
 * hides then answer alike (404, or the refusal they had before), so no answer
 * tells a hidden agent or skill from a name nobody uses (AD45). One stat.
 */
export async function configTreeListedFile(tree: ConfigTree, path: string): Promise<boolean> {
  if (!configTreeListed(tree, path)) return false;
  const configPath = configPathOf(path, tree.access.root);
  return !!configPath && (await configFileExistsAt(tree.cv, configPath, tree.head));
}

/** The level a listing shows at tree path `path`: the caller's level, else `list` where {@link configTreeListed}. */
function shownAccess(tree: ConfigTree, path: string): PathLevel | 'list' {
  const access = configTreeAccess(tree, path);
  return access === 'none' && configTreeListed(tree, path) ? 'list' : access;
}

/**
 * The level a listing shows at folder `folder` below a top folder, which holds
 * a file the listing shows: {@link shownAccess}, else `list` where a "Can
 * list" row covers it (`listedTreePath`) and the read scope does not hide it
 * (AD45), the level the folder's sharing shows (AD82). A level opens no such
 * folder by itself (`levelOpensPath`) when the root imports its files one by
 * one: a resource collection's own folder (`app-configs`, AD91).
 */
function shownFolderAccess(tree: ConfigTree, folder: string): PathLevel | 'list' {
  const access = shownAccess(tree, folder);
  if (access !== 'none' || !listedTreePath(folder, tree.access)) return access;
  const configPath = configPathOf(folder, tree.access.root);
  return configPath && !tree.level.hidden(configPath) ? 'list' : access;
}

/** The config path of Files path `path`, or null: it names no config file (an area folder, `/Config/agents/notes.md`, workspace content). */
function configFileOf(tree: ConfigTree, path: string): string | null {
  const configPath = configPathOf(path, tree.access.root);
  return configPath && !isContentPath(configPath, { oneTree: tree.oneTree }) ? configPath : null;
}

/**
 * Whether a listing, a read or a write shows config file `path` (a config
 * path) to the caller at all: with `project.file.read` every one; without it
 * only a path a level opens (`levelOpensPath`). Its level decides the rest.
 */
function shownFile(tree: ConfigTree, path: string): boolean {
  return tree.opens === null || levelOpensPath(path, tree.opens);
}

/**
 * The config entry of the Files root (decision AD81): `/Config`, where the
 * caller sees something in it: a level above none on `/Config`, on its
 * agent or skills folder, or on the rest (the root manifest's level, where
 * the seed writes it), or a config grant on a path in it. Reads nothing.
 */
export function configTreeTopEntries(tree: ConfigTree): ConfigTreeEntry[] {
  if (!tree.repository) return [];
  const top = CONFIG_TREE.config;
  const access = shownAccess(tree, top);
  // AD82: a "Can list" row in `/Config` shows it too.
  const listedIn = tree.access.listed?.some((row) => pathWithinFolder(row, top)) ?? false;
  const sees =
    access !== 'none' ||
    listedIn ||
    reachedAreas(tree).length > 0 ||
    configTreeAccess(tree, configAreaProbe(top, tree.access.root)) !== 'none' ||
    tree.access.grants.some((g) => pathWithinFolder(g.path, top));
  return sees ? [{ path: top, name: top.slice(1), type: 'dir' as const, size: 0, mtime: 0, access }] : [];
}

/** The area folders of `/Config` (`/Config/agents`, `/Config/skills`) the caller reaches: a level above none there, a config grant in it, or "Can list" (AD82). */
function reachedAreas(tree: ConfigTree): string[] {
  return [CONFIG_TREE.agents, CONFIG_TREE.skills].filter(
    (area) =>
      shownAccess(tree, area) !== 'none' ||
      tree.access.grants.some((g) => pathWithinFolder(g.path, area)) ||
      (tree.access.listed?.some((row) => pathWithinFolder(row, area)) ?? false),
  );
}

/** One config file of the head under a tree folder: its tree path, config path and size. */
interface TreeFile {
  tree: string;
  path: string;
  size: number;
}

/**
 * Every config file of the head below tree folder `folder` (workspace
 * content never): one listing of its config folder. Empty when the head
 * holds no such folder, or `folder` names a file.
 */
async function filesUnder(tree: ConfigTree, folder: string): Promise<TreeFile[]> {
  const root = tree.access.root;
  const prefix = configTreeSource(folder, root);
  if (prefix === null) return [];
  let listed;
  try {
    listed = await readConfigTree(tree.cv, { at: tree.head, ...(prefix ? { prefix } : {}), maxPages: CONFIG_LIST_MAX_PAGES });
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'not_a_directory') return [];
    throw err;
  }
  return listed
    .filter((f) => !isContentPath(f.path, { oneTree: tree.oneTree }))
    .map((f) => ({ tree: treePath(f.path, root), path: f.path, size: f.size ?? 0 }))
    .filter((f) => f.tree !== folder && pathWithinFolder(f.tree, folder));
}

/**
 * The listing of tree folder `folder`: its own level and the entries the
 * caller sees (a file above none; a folder that holds one), in byte order.
 * Null (404): no such folder at the head, or the caller sees no file in it.
 * The volume holds no empty folder, so a folder below a top folder whose
 * every file is hidden answers as an absent one: it names nothing (a closed
 * agent's prompt folder). A top folder is always there; one the caller
 * reaches only through a grant below it lists empty until a file is there.
 */
export async function listConfigTreeFolder(tree: ConfigTree, folder: string): Promise<{ access: PathLevel | 'list'; entries: ConfigTreeEntry[] } | null> {
  const files = await filesUnder(tree, folder);
  const top = CONFIG_TREE_FOLDERS.includes(folder);
  if (!top && files.length === 0) return null;
  // AD82: an entry at "Can list" shows by name ({@link configTreeListed}).
  const visible = files.filter((f) => (shownFile(tree, f.path) && configTreeAccess(tree, f.tree) !== 'none') || configTreeListed(tree, f.tree));
  if (!top && visible.length === 0) return null;
  const access = top ? shownAccess(tree, folder) : shownFolderAccess(tree, folder);
  const granted = tree.access.grants.some((g) => pathWithinFolder(g.path, folder));
  // `/Config` shows each area folder the caller reaches, empty or not (AD81), as the root shows `/Config` for it.
  const areas = folder === CONFIG_TREE.config ? reachedAreas(tree) : [];
  if (access === 'none' && visible.length === 0 && !granted && areas.length === 0) return null;
  const entries = new Map<string, ConfigTreeEntry>();
  for (const area of areas) entries.set(area, { path: area, name: area.slice(folder.length + 1), type: 'dir', size: 0, mtime: 0, access: shownAccess(tree, area) });
  for (const f of visible) {
    const rest = f.tree.slice(folder.length + 1);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      // A file at "Can list" shows no size: its name only.
      const fileAccess = shownAccess(tree, f.tree);
      entries.set(f.tree, { path: f.tree, name: rest, type: 'file', size: fileAccess === 'list' ? 0 : f.size, mtime: 0, access: fileAccess });
      continue;
    }
    const dir = `${folder}/${rest.slice(0, slash)}`;
    if (!entries.has(dir)) entries.set(dir, { path: dir, name: rest.slice(0, slash), type: 'dir', size: 0, mtime: 0, access: shownFolderAccess(tree, dir) });
  }
  return { access, entries: [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/** The bytes of config file `path` at the head; null (404) when it is no file there or the caller's level is none. */
export async function readConfigTreeFile(tree: ConfigTree, path: string): Promise<Uint8Array | null> {
  const configPath = configFileOf(tree, path);
  if (!configPath || !shownFile(tree, configPath) || configTreeAccess(tree, path) === 'none') return null;
  try {
    return await readConfigFileBytes(tree.cv, configPath, { at: tree.head });
  } catch (err) {
    if (isRepoFileNotFoundError(err) || (err instanceof DriveStorageError && err.code === 'not_a_file')) return null;
    throw err;
  }
}

/** UTF-8 text of `bytes`, or null when they are not valid UTF-8. A leading byte order mark stays. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

const notText = (what: string) =>
  refuse(422, `${what} is not UTF-8 text; a config file is text. Nothing was saved. Keep other files in a folder outside /Config.`, CONFIG_FILE_NOT_TEXT_CODE);

/** What the write path reads of the request beyond the actor, as `POST /config/changes` reads it. */
export interface ConfigTreeRequest {
  /** `c.get('authType')`. */
  authType: string;
  /** `isProjectSessionPrincipal(c)`. */
  sessionPrincipal: boolean;
  /** `getAgentGrant(c)`. */
  agentGrant: AgentGrant | null;
  /** `callerKortixSessionId(c)`: the session whose open held change an agent's held change joins. */
  sessionId: string | null;
  /** `c.get('onBehalfOfUserId')`; undefined: read from the credential. */
  onBehalfOfUserId?: string | null;
  /** `claimRequestAnswer(c)`: asked last, before a hold commits. */
  claimAnswer: () => boolean;
  /** `configBoundaryHold(c)`: in view mode, the agent boundary refused the write, so it is held for a person with this reason. */
  needsPerson?: ConfigChangeRefused | null;
}

/** The writer of a config tree write ({@link configTreeWriter}): a writer of the config write path. */
export type ConfigTreeWriter = ConfigWriter;

/** One write's options: the writer ({@link configTreeWriter}), the version the caller read (default: the head), the request's deadline. */
export interface ConfigTreeWriteOptions {
  writer: ConfigTreeWriter;
  base?: string;
  deadline?: AbortSignal;
}

/**
 * The writer of a config tree write, or the refusal `POST /config/changes`
 * gives it after its read right (projects/routes/config-versions.ts
 * `forWrite`), with that route's status and body: a person's direct save
 * without `project.gitops.push` (`directApplyRefusal`). The writer's hold
 * rule is every config writer's (an agent session's change may be held,
 * 202; a person's never is), and its scope is the write scope
 * ({@link writeScope}). The route asks the read right before this.
 */
export async function configTreeWriter(tree: ConfigTree, request: ConfigTreeRequest): Promise<{ ok: true; writer: ConfigWriter } | { ok: false; refused: ConfigTreeWrite }> {
  const writer: ConfigWriter = { actor: tree.actor, ...request, hold: await configHoldRule({ actor: tree.actor, ...request }, tree.row), hiddenAt: writeScope(tree) };
  const denied = await directApplyRefusal(writer, tree.row);
  return denied ? { ok: false, refused: { ok: true, answer: { ok: false, ...denied } } } : { ok: true, writer };
}

const filesWord = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/**
 * Save `bytes` (UTF-8 text) as config file `path`, whole: a new file or a
 * new copy. 400 for a Files path that names no config file, 404 at level
 * none or on a path the caller is not shown ({@link shownFile}), naming
 * nothing, 422 for bytes that are not text; else the write path's answer.
 */
export async function writeConfigTreeFile(tree: ConfigTree, path: string, bytes: Uint8Array, opts: ConfigTreeWriteOptions): Promise<ConfigTreeWrite> {
  const configPath = configFileOf(tree, path);
  if (!configPath) return pathInvalid(path, tree.oneTree);
  if (!shownFile(tree, configPath) || configTreeAccess(tree, path) === 'none') return notFound();
  const content = textOf(bytes);
  if (content === null) return notText('This file');
  return submit(tree, opts, { files: [{ path: configPath, content }], removes: [], message: `Save ${filesWord(1)} in Files` });
}

/**
 * The config files a delete or a move of tree path `path` takes, at the
 * head: the file, or every file below the folder. 400 for a top folder; 404
 * when the head holds none there, the caller's level there is none, the file
 * is one the caller is not shown ({@link shownFile}), or the caller sees none
 * of the folder's files (as for an absent folder); 403
 * `config_tree_folder_partly_hidden` for a folder that holds a file the
 * caller cannot see beside one they see (it is not theirs to empty).
 */
async function filesAt(tree: ConfigTree, path: string): Promise<{ folder: boolean; files: TreeFile[] } | ConfigTreeWrite> {
  if (CONFIG_TREE_FOLDERS.includes(path)) return refuse(400, 'This folder holds the workspace config: it cannot be moved, renamed or deleted');
  const configPath = configFileOf(tree, path);
  if (!configPath || configTreeAccess(tree, path) === 'none') return notFound();
  const stat = await statConfigPath(tree.cv, configPath, tree.head);
  if (stat?.type === 'file') return shownFile(tree, configPath) ? { folder: false, files: [{ tree: path, path: configPath, size: stat.size }] } : notFound();
  const files = stat?.type === 'dir' ? await filesUnder(tree, path) : [];
  const hidden = files.filter((f) => !shownFile(tree, f.path) || configTreeAccess(tree, f.tree) === 'none').length;
  if (files.length === hidden) return notFound();
  if (hidden > 0) {
    return refuse(403, 'This folder holds config files you cannot see, so it cannot be moved or deleted as a whole. Move or delete the files you see one by one.', 'config_tree_folder_partly_hidden');
  }
  return { folder: true, files };
}

/**
 * Delete config file or folder `path`: one change that removes the file, or
 * every file below the folder (`recursive`; without it a folder that holds
 * files answers 409, as Files does). A top folder: 400.
 */
export async function removeConfigTreePath(tree: ConfigTree, path: string, recursive: boolean, opts: ConfigTreeWriteOptions): Promise<ConfigTreeWrite> {
  const found = await filesAt(tree, path);
  if ('ok' in found) return found;
  if (found.folder && !recursive) return refuse(409, 'This folder is not empty: delete it with everything in it');
  return submit(tree, opts, { files: [], removes: found.files.map((f) => f.path), message: `Delete ${filesWord(found.files.length)} in Files` });
}

/**
 * Move or rename config file or folder `from` to `to`, both in the config
 * tree: one change that writes each file at its new path (its bytes at the
 * head, as text) and removes it at the old one. 400 for a top folder, a
 * destination that names no config path (an agent file is
 * `/Config/agents/<name>.yaml`), or a move past the bounds of one change; 404 for
 * what the caller cannot see, at either end; 409 when the destination holds
 * a file; 422 for a file that is not text.
 */
export async function moveConfigTreePath(tree: ConfigTree, from: string, to: string, opts: ConfigTreeWriteOptions): Promise<ConfigTreeWrite> {
  if (CONFIG_TREE_FOLDERS.includes(to)) return refuse(400, 'This folder holds the workspace config: nothing moves onto it');
  const found = await filesAt(tree, from);
  if ('ok' in found) return found;
  const moves: Array<{ from: TreeFile; to: string }> = [];
  for (const f of found.files) {
    const target = `${to}${f.tree.slice(from.length)}`;
    const configPath = configFileOf(tree, target);
    if (!configPath) return pathInvalid(target, tree.oneTree);
    if (!shownFile(tree, configPath) || configTreeAccess(tree, target) === 'none') return notFound();
    moves.push({ from: f, to: configPath });
  }
  if (moves.length * 2 > CONFIG_CHANGE_MAX_PATHS || moves.reduce((sum, m) => sum + m.from.size, 0) > CONFIG_CHANGE_MAX_BYTES) {
    return refuse(400, `A move writes and removes at most ${CONFIG_CHANGE_MAX_PATHS} paths and ${CONFIG_CHANGE_MAX_BYTES} bytes in one change. Nothing was saved.`, 'config_change_too_large');
  }
  const destination = configFileOf(tree, to);
  if (destination && (await statConfigPath(tree.cv, destination, tree.head))) return refuse(409, `${to} already exists`);
  const files: Array<{ path: string; content: string }> = [];
  for (const m of moves) {
    const content = textOf(await readConfigFileBytes(tree.cv, m.from.path, { at: tree.head }));
    if (content === null) return notText(m.from.tree);
    files.push({ path: m.to, content });
  }
  return submit(tree, opts, { files, removes: moves.map((m) => m.from.path), message: `Move ${filesWord(moves.length)} in Files` });
}

/**
 * Send one change through the write path as the caller, on the caller's base
 * (default: the head this request read). What it throws answers as
 * `POST /config/changes` answers it: an unknown base 404, a save that may
 * have landed or a storage service without the save contract its code, a
 * volume outage 503 `config_volume_unavailable` (thrown).
 */
async function submit(tree: ConfigTree, opts: ConfigTreeWriteOptions, change: { files: Array<{ path: string; content: string }>; removes: string[]; message: string }): Promise<ConfigTreeWrite> {
  try {
    return { ok: true, answer: await submitConfigChange(opts.writer, tree.row, { ...change, base: opts.base ?? tree.head }, opts.deadline) };
  } catch (err) {
    const known = versionReadRefusal(err) ?? storageRefusal(err);
    if (known) return { ok: true, answer: { ok: false, ...known } };
    throw volumeReadUnavailable(tree.row.projectId, err) ?? err;
  }
}

/**
 * The caller's write scope at the head and at `refs` (the read scope with
 * `need: 'write'`, as projects/routes/config-versions.ts `hiddenAt` asks it
 * for `POST /config/changes`), failing closed: a path of an agent or a skill
 * IAM closes to the caller is hidden unless a config grant opens it at write
 * or above; when the config at the head or at one of `refs` cannot be read,
 * every path is hidden. The write path answers a hidden path 404.
 */
function writeScope(tree: ConfigTree): ScopeAt {
  const ctx = { actor: tree.actor, projectId: tree.row.projectId, row: tree.row, need: 'write' as const, access: tree.access };
  return async (refs) => {
    const deniers = await resourceDeniersAtVersions(ctx, tree.head, refs, refs.length);
    if (!deniers) return null;
    const atRefs = refs.map((ref) => deniers.at(ref));
    if (deniers.head === undefined || atRefs.some((denier) => denier === undefined)) return () => true;
    const all = [deniers.head, ...atRefs].filter((denier): denier is ResourceDenier => !!denier);
    return all.length ? (path: string) => all.some((denier) => denier.isDenied(path)) : null;
  };
}
