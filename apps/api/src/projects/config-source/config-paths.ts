/**
 * What a config path is (Config Volume Plan P3.2): the files of a workspace
 * repository that move to its config volume. Every other file is workspace
 * content, which plan task P6.1 moves to the Drive.
 *
 * The rule: a path a config reader needs is a config path. Each path has one
 * class ({@link ConfigPathClass}), matched case-sensitively from the
 * repository root (git paths are case-sensitive, and so is every reader):
 *
 * - `manifest`: the manifest names of the `manifest_path` stem (`.yaml`,
 *   `.yml`, legacy `.toml`), and the root `kortix.yaml` / `kortix.yml`, which
 *   the eval reader reads by name (`evals/config.ts` `readManifestEvals`).
 * - `convention`: the root `AGENTS.md` and `CLAUDE.md`, and every file under
 *   the fixed folders `agents/`, `skills/`, `workflows/`, `tools/`, `evals/`,
 *   `prompts/`, `commands/`, `connectors/`, `triggers/` and the legacy harness
 *   folders `harnesses/opencode/` and `.kortix/opencode/`, and a path that is
 *   one of those folder names itself (a file, symlink or gitlink).
 * - `reference`: a file, or every file under a folder, that the manifest or
 *   a row of the workspace names ({@link ConfigReferences}). The git half of
 *   the import (`git-import.ts`) collects them with each reader's own
 *   resolver: the merged manifest (imports, `prompt_file`, skill folders,
 *   tool modules, environment `dockerfile`, connector `spec`), the eval
 *   suites (`resolveSuite`), the legacy conversion (`config_dir`, the files
 *   it reads), a Postman `spec` (`resolvePostmanSource`) and the sandbox
 *   template rows (`dockerfile_path`).
 * - `closure`: a file the release builder lists for an agent of the manifest
 *   (`agentReleaseFiles`, `repo-agent` scope, every agent): a tool module's
 *   imports, the module-resolution files from its folder up to the root, a
 *   local pi package, and every path a skill's text files link to.
 *
 * `memory/` (agent memory) and `apps/<slug>/` (app source) are content. A
 * path there that has a class above is not dropped: {@link isContentPath}
 * names it, and the import refuses the workspace.
 */

import { isCanonicalRepoPath, walkRepositoryPaths } from '@kortix/manifest-schema';
import { CONFIG_FOLDERS, CONFIG_ROOT_FILES, type ConfigFolder, URI_SCHEME as SCHEME, canonicalTreePath, configFolderOf, manifestNames, openedPath, configRelativePath as relative } from '../../shared/config-folders';

/**
 * The fixed config folders ({@link CONFIG_FOLDERS}) and the folder a path is
 * in ({@link configFolderOf}) live in shared/config-folders.ts, so the path
 * access rule (iam/path-access.ts) reads the same list. Every file under one
 * is config, and so is a file named as one.
 */
export { CONFIG_FOLDERS, type ConfigFolder, configFolderOf };

const ROOT_FILES = new Set(CONFIG_ROOT_FILES);

/**
 * Why a path is on the config volume. `tree` only with `config_one_tree`
 * ({@link ConfigPathRules.oneTree}): a repository file no config reader
 * reads. It is stored, versioned and shared like config, and no config
 * release ships it ({@link isRuntimeConfigPath}).
 */
export type ConfigPathClass = 'manifest' | 'convention' | 'reference' | 'closure' | 'tree';

export const CONFIG_PATH_CLASSES: readonly ConfigPathClass[] = ['manifest', 'convention', 'reference', 'closure', 'tree'];

/** Files and folders the manifest (or a row of the workspace) names, as repository-relative paths. */
export interface ConfigReferences {
  files: ReadonlySet<string>;
  /** Folder paths with no trailing slash: every file under one is config. */
  folders: readonly string[];
}

export const NO_CONFIG_REFERENCES: ConfigReferences = { files: new Set(), folders: [] };

export interface ConfigPathRules {
  /** The project's `manifest_path` (default `kortix.yaml`). */
  manifestPath?: string | null;
  references?: ConfigReferences;
  /** The files the release builder lists for any agent (`agentReleaseFiles`). */
  closure?: ReadonlySet<string>;
  /**
   * The workspace's flag `config_one_tree` (one-tree plan, P1): every path
   * but `memory/` is on the config volume, a path with no other class is
   * `tree`, and `memory/` is the only content.
   */
  oneTree?: boolean;
}

/**
 * The paths a reader opens by name whatever the manifest says: the manifest
 * names and the fixed folders (no trailing slash). With the files and folders
 * the manifest references, these are the paths a symlink must not stand in
 * for (`git-import.ts`).
 */
export function fixedConfigPaths(manifestPath: string | null | undefined): string[] {
  return [...new Set([...manifestNames(manifestPath), ...CONFIG_FOLDERS])];
}

/**
 * The config paths by name alone, as {@link isConfigPath} decides them with
 * no references and no closure: `files`, the manifest names and the root
 * files that are not content, and the fixed folders' own paths (a file named
 * as a fixed folder is config, {@link configFolderOf}); `folders`, the fixed
 * folders with no trailing slash. Such a path is config exactly when `files`
 * holds it or it is under one of `folders`.
 */
export function configPathsByName(manifestPath: string | null | undefined): { files: string[]; folders: string[] } {
  return {
    files: [...new Set([...manifestNames(manifestPath), ...ROOT_FILES, ...CONFIG_FOLDERS])].filter((path) => !isContentPath(path)),
    folders: [...CONFIG_FOLDERS],
  };
}

/**
 * True for workspace content that a config reader must never need: anything
 * under `memory/`, and anything under `apps/<slug>/` (a file directly in
 * `apps/` is no app's).
 */
export function isContentPath(path: string, rules: Pick<ConfigPathRules, 'oneTree'> = {}): boolean {
  const p = relative(path);
  if (!p) return false;
  if (p.startsWith('memory/')) return true;
  // One tree: `memory` itself is the memory folder's place (`/Memory`), never a tree file.
  if (rules.oneTree) return p === 'memory';
  return p.startsWith('apps/') && p.split('/').length >= 3;
}

/**
 * True for workspace content ({@link isContentPath}), or a folder whose every
 * path is content (`memory`, `apps/<slug>`), in any form (a leading `/` or
 * `./`, a trailing `/`). No config level opens it ({@link levelOpensPath}
 * says no to it too): the test of a view-mode session's config versions
 * (projects/routes/config-versions.ts).
 */
export function isWorkspaceContent(path: string, rules: Pick<ConfigPathRules, 'oneTree'> = {}): boolean {
  const p = canonicalTreePath(path);
  return isContentPath(p, rules) || isContentPath(`${p}/child`, rules);
}

/**
 * The class of `path` under `rules`, or null when no reader needs it. It does
 * not look at {@link isContentPath}: the caller decides what a content path
 * with a class means.
 */
export function configPathClass(path: string, rules: ConfigPathRules = {}): ConfigPathClass | null {
  const p = relative(path);
  if (!p) return null;
  if (manifestNames(rules.manifestPath).includes(p)) return 'manifest';
  // A path that IS a fixed folder's name (a file, symlink or gitlink named
  // `agents`, `skills`, …) is config too: it stands where a reader looks.
  if (ROOT_FILES.has(p) || configFolderOf(p) !== null) return 'convention';
  const refs = rules.references ?? NO_CONFIG_REFERENCES;
  if (refs.files.has(p) || refs.folders.some((folder) => p.startsWith(`${folder}/`))) return 'reference';
  if (rules.closure?.has(p)) return 'closure';
  if (rules.oneTree && !isContentPath(p, rules)) return 'tree';
  return null;
}

/** True when `path` is on the config volume: it has a class and is not content. */
export function isConfigPath(path: string, rules: ConfigPathRules = {}): boolean {
  return !isContentPath(path, rules) && configPathClass(path, rules) !== null;
}

/**
 * True when a config reader reads `path`: a config path whose class is not
 * `tree`. What a config release ships and the compiled config may name. With
 * `config_one_tree` off it equals {@link isConfigPath}.
 */
export function isRuntimeConfigPath(path: string, rules: ConfigPathRules = {}): boolean {
  if (isContentPath(path, rules)) return false;
  const cls = configPathClass(path, rules);
  return cls !== null && cls !== 'tree';
}

/**
 * Whether a config level may open `path` to a reader without
 * `project.file.read` (a config grant, or the role rule of a member): a
 * config path under `rules` ({@link isConfigPath}, the test check 1 of the
 * config write path refuses a new path by), or a folder that holds config
 * paths only (a folder the manifest references). Every other path of the
 * config volume (`docs/open.md`, which the manifest does not name) is the
 * project folder's (`/Project`, where the project folder import copies every
 * path that is no config path), and so is workspace content: no level opens
 * it. `rules`: the served manifest's (`levelReadRules`,
 * lib/config-volume-head.ts). Any form of path (a leading `/` or `./`, a
 * trailing `/`). The one test of the Files tree (projects/config-tree.ts),
 * the raw file routes' gate and read scope (lib/http-project-access.ts,
 * lib/project-resources.ts) and every history read in view mode
 * (lib/workspace-git-access.ts `viewHistoryHides`).
 */
export function levelOpensPath(path: string, rules: ConfigPathRules): boolean {
  const p = canonicalTreePath(path);
  return p !== '' && (isConfigPath(p, rules) || isConfigPath(`${p}/child`, rules));
}

function table(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The entries of a list (`connectors`); nothing for any other shape. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A repository path as a reference, `./` removed; null for a URL, an absolute path, `..`, or a path that names nothing. */
export function referencePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim().replace(/\/+$/, '');
  if (SCHEME.test(path) || path.startsWith('/')) return null;
  return relative(path);
}

/**
 * The repository path a file read opens for `value` (shared/config-folders.ts
 * `openedPath`): the one resolver of the AD49 check and the release builder,
 * so `memory#x` opens `memory#x` for both. {@link isCanonicalPath} refuses a
 * value it opens otherwise than written, when new.
 */
export { openedPath };

/**
 * True when `value` is a repository path written as every reader opens it,
 * so no reader opens another file than the one it names: from the
 * repository root, no space around it, no empty, `.` or `..` segment (no
 * `//`, leading `./`, `/./`, leading or trailing `/`), no `\`, no control
 * character, no percent-encoded byte, no `?` or `#`. With `folderSlash` (an
 * import: a folder import ends in `/`, manifest-schema `IMPORT_PATH_PATTERN`)
 * one trailing `/` is allowed. The rule of a `manifest_path`
 * (`manifestPathRefusal`, shared/config-folders.ts), plus what a URL decoder
 * (`%2F`) and a link reader (`?`, `#`: the release builder's `resolveRelative`
 * for a skill text's links, config-releases/release-tree.ts) read otherwise.
 * The manifest validator reports the same values (manifest-schema
 * `isCanonicalRepoPath`, Drive-style Access Plan A7.8).
 */
export const isCanonicalPath: (value: string, folderSlash?: boolean) => boolean = isCanonicalRepoPath;

/** A connector `spec` that is a repository path (not a URL), with its provider. */
export function repositorySpecs(raw: Record<string, unknown>): Array<{ provider: string | null; spec: string }> {
  return list(raw.connectors).flatMap((entry) => {
    const t = table(entry);
    const spec = referencePath(t?.spec);
    return spec ? [{ provider: typeof t?.provider === 'string' ? t.provider : null, spec }] : [];
  });
}

/**
 * The agents of a merged manifest document (`raw`) by the file each names as
 * its `prompt_file` (a repository path, as {@link configReferences} reads it):
 * file → agent names. That file is its agent's for the write decision (AD20,
 * AD28), wherever it lives.
 */
export function promptFileAgents(raw: Record<string, unknown>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const [name, entry] of Object.entries(table(raw.agents) ?? {})) {
    const file = referencePath(table(entry)?.prompt_file);
    if (file) owners.set(file, [...(owners.get(file) ?? []), name]);
  }
  return owners;
}

/**
 * A repository path a manifest key names: the key (`commands.ship.prompt_file`,
 * a list entry by its `slug`: `connectors.crm.spec`), the path, and whether
 * it names a folder or may name one (a skill, a pi package, eval tasks).
 */
export interface ConfigReference {
  key: string;
  /** The path a file read opens ({@link openedPath}). */
  path: string;
  folder: boolean;
  /** The value as the manifest writes it (`memory//job.yaml`). */
  value: string;
}

/** What a walked key names: a `file`, a `folder`, or `either` (a pi package source is a module file or a package folder). */
type WalkKind = 'file' | 'folder' | 'either';

/** One value a walked key holds: the key, the value as written, and what it names. */
type WalkVisit = (key: string, value: unknown, kind: WalkKind) => void;

/**
 * The one walk of every manifest key that names a repository file or
 * folder, in a merged manifest document (`raw`, imports resolved): the
 * imported files (`importFiles`, key `imports`), every key of the manifest
 * validator's walk (manifest-schema `walkRepositoryPaths`: the `prompt_file`
 * of agents and commands, skill folders, tool modules, environment and
 * template `dockerfile`s, connector `spec`s, pi package sources of
 * extensions, eval suite `config` files and `tasks` / `datasets` folders),
 * and a legacy manifest's OpenCode folder (`legacyOpencodeDir`). A remote
 * eval source (`git_url`) is a path in another repository: not visited. The
 * schema-driven test (config-paths.test.ts) fails when a repository path
 * field of the manifest schema is missing here.
 */
function walkManifest(raw: Record<string, unknown>, importFiles: readonly string[], legacyOpencodeDir: string | null, visit: WalkVisit): void {
  for (const path of importFiles) visit('imports', path, 'file');
  // A pi package source is a module file or a package folder (A4.9 gap 7): `either`.
  walkRepositoryPaths(raw, (key, value, folder) => visit(key, value, key.startsWith('extensions.') && key.endsWith('.pi') ? 'either' : folder ? 'folder' : 'file'));
  if (legacyOpencodeDir) visit('opencode.config_dir', legacyOpencodeDir, 'folder');
}

/**
 * Every repository path a merged manifest document (`raw`, imports resolved)
 * names ({@link walkManifest}), with the key that names it, the value as
 * written, and the path a file read opens for it ({@link openedPath}:
 * `memory//job.yaml` is recorded as `memory/job.yaml`). A value no store
 * opens (a URL, an `npm:` pin, a leading `/`, `..`) names nothing here.
 * The walk of {@link contentDeclarations}.
 */
export function manifestReferences(raw: Record<string, unknown>, importFiles: readonly string[] = [], legacyOpencodeDir: string | null = null): ConfigReference[] {
  const out: ConfigReference[] = [];
  walkManifest(raw, importFiles, legacyOpencodeDir, (key, value, kind) => {
    const path = openedPath(value);
    if (path) out.push({ key, path, folder: kind !== 'file', value: value as string });
  });
  return out;
}

/** How {@link isCanonicalPath} asks a path to be written: the one text a refused save and a refused switch give. */
export const CANONICAL_SPELLING_RULE =
  'from the repository root, with no empty, "." or ".." segment, no leading or trailing "/" (a folder import may end in one), no "\\", no percent-encoded byte, no "?" or "#", and no space around it';

/**
 * The values of the walked keys ({@link walkManifest}) and of the document's
 * declared `imports` that are repository paths not written as every reader
 * opens them ({@link isCanonicalPath}): (key, value) pairs, the value as
 * written. A URL or other `scheme:` value, and a blank one, is no repository
 * path. With `path_access` on, a change may not add such a pair
 * (config-source/apply-change.ts `contentDeclarationRefusal`), and the switch
 * refuses a head that holds one (agent-split.ts `refuseContentDeclarations`).
 */
export function misspelledReferences(raw: Record<string, unknown>): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const visit = (key: string, value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || SCHEME.test(value.trim())) return;
    if (!isCanonicalPath(value, key === 'imports')) out.push({ key, value });
  };
  walkManifest(raw, [], null, visit);
  for (const value of list(raw.imports)) visit('imports', value);
  return out;
}

/** The folder a session's box mounts the Drive at (drives/folders.ts `DRIVES_ROOT`): every path under it is Drive content. */
export const BOX_DRIVES_ROOT = '/drives';

/**
 * True for workspace content as a config file may name it: a repository
 * path that is content ({@link isContentPath}) or a folder whose files are
 * (`memory`, `apps/site`), or a path under the box's Drive mount
 * (`/drives/...`, {@link BOX_DRIVES_ROOT}).
 */
export function namesContent(path: string, folder: boolean, rules: Pick<ConfigPathRules, 'oneTree'> = {}): boolean {
  if (path === BOX_DRIVES_ROOT || path.startsWith(`${BOX_DRIVES_ROOT}/`)) return true;
  return isContentPath(path, rules) || (folder && isContentPath(`${path}/child/file`, rules));
}

/**
 * Every manifest key that holds a command (or a list of them) a box runs:
 * each command field of the manifest schema but an App's own (`apps.*`, which
 * run on the App's machine, never in an agent's box), and `sandbox.on_boot`,
 * which the daemon reads and the schema does not name. `*` is any entry.
 * config-paths.test.ts fails when the schema gains a command field that is
 * not here.
 */
export const BOX_COMMAND_KEYS = [
  'agents.*.run',
  'agents.*.workspace.setup',
  'config_validator',
  'environments.*.entrypoint',
  'environments.*.setup',
  'sandbox.on_boot',
  'sandbox.templates.*.entrypoint',
  'sandboxes.*.entrypoint',
] as const;

/**
 * The {@link BOX_COMMAND_KEYS} a merged manifest document sets. The text of a
 * command does not say which files it opens (AD54), so a caller asks only
 * whether one is there. A value of any other shape counts: fail closed.
 */
export function boxCommandKeys(raw: Record<string, unknown>): string[] {
  const at = (value: unknown, [key, ...rest]: readonly string[]): boolean => {
    if (key === undefined) return !(value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length));
    if (value === null || typeof value !== 'object') return false;
    if (key === '*') return Object.values(value).some((entry) => at(entry, rest));
    return at((value as Record<string, unknown>)[key], rest);
  };
  return BOX_COMMAND_KEYS.filter((key) => at(raw, key.split('.')));
}

/**
 * The declarations of workspace content (`memory/`, `apps/<slug>/`,
 * {@link isContentPath}) a merged manifest document (`raw`, its imported files
 * `importFiles`, a legacy manifest's `legacyOpencodeDir`) makes: each
 * {@link manifestReferences} pair whose path is content, or names a folder
 * whose files are (`memory/skills/x`, `apps/site`, `apps`). Sorted by key,
 * then path. The rule of Drive-style Access Plan AD49: a key that newly reads
 * content is refused, also when another key reads the same path already
 * (config-source/apply-change.ts `contentDeclarationRefusal`).
 *
 * Decision AD54: the text of a command the config runs is no boundary, and
 * this walk does not read it. AD49 covers (a) the paths a config field
 * declares (this walk) and (b) every file the release builder ships (the
 * imports of tool and pi package modules, a tool's folders, the files an
 * eval config or a Postman spec names: nested-references.ts). There,
 * content would become config. A shell command (a program agent's `run`, a
 * `setup` step and its `cwd`, an environment's `entrypoint`,
 * `config_validator`) is open-ended: a parser of its words cannot prove what
 * it opens (quotes, escapes, `bash -c`, variables, other spellings of a
 * path). Each runs in a box under that box's own view, never in the API
 * process, the worker or the compile (config-paths.test.ts
 * `COMMAND_EXECUTORS`). There it reads only what the box mounts, as the
 * agent's own tools do, and a writer who may edit the command may edit the
 * agent's prompt, which can direct the same read. The boundaries are the
 * box's view (AD24: the folders a session mounts) and the writer's ceiling
 * (the permission each key needs).
 */
export function contentDeclarations(
  raw: Record<string, unknown>,
  importFiles: readonly string[] = [],
  legacyOpencodeDir: string | null = null,
  rules: Pick<ConfigPathRules, 'oneTree'> = {},
): ConfigReference[] {
  return manifestReferences(raw, importFiles, legacyOpencodeDir)
    .filter(({ path, folder }) => namesContent(path, folder, rules))
    .sort((a, b) => (a.key === b.key ? a.path.localeCompare(b.path) : a.key < b.key ? -1 : 1));
}

/**
 * The files and folders of {@link walkManifest}: what a merged manifest
 * document names (`raw`, imports resolved), plus the imported files
 * themselves (`importFiles`). Every key the walk reads is classified (A4.9):
 * the extension pi sources, the eval suites' `config` files and `tasks` /
 * `datasets` folders and the template `dockerfile`s too, as the git import
 * (`referencesAt`, config-source/git-import.ts) and the release builder read
 * them. A pi source may be a module file or a package folder: both.
 * Each value as {@link referencePath} reads it, the rule config paths had
 * before the AD49 walk (`memory//x` names nothing here).
 */
export function configReferences(raw: Record<string, unknown>, importFiles: readonly string[] = []): { files: Set<string>; folders: Set<string> } {
  const files = new Set<string>();
  const folders = new Set<string>();
  walkManifest(raw, importFiles, null, (_key, value, kind) => {
    const path = referencePath(value);
    if (!path) return;
    if (kind !== 'folder') files.add(path);
    if (kind !== 'file') folders.add(path);
  });
  return { files, folders };
}
