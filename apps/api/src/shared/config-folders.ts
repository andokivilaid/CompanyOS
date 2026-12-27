/**
 * The fixed config folders of a workspace and the folder a config path is in
 * (Config Volume Plan P3.2). Pure, so the path access rule
 * (iam/path-access.ts) and the config path classes
 * (projects/config-source/config-paths.ts, which re-exports these names) read
 * one list. The check of a `manifest_path` a request writes
 * ({@link manifestPathRefusal}) reads it too. The one import is the control
 * character rule that a config change path keeps (`@kortix/api-contract`).
 */
import { CONFIG_PATH_CONTROL_CHARACTER } from '@kortix/api-contract';

/**
 * The fixed config folders, from the repository root, with no trailing
 * slash. Every file under one is config, and so is a file named as one. The
 * right to write in each is keyed by this list (`CONFIG_FOLDER_WRITE` in
 * iam/path-access.ts): a folder added here does not compile until it has its
 * right there.
 */
export const CONFIG_FOLDERS = [
  'agents',
  'skills',
  'workflows',
  'tools',
  'evals',
  'prompts',
  'commands',
  'connectors',
  'triggers',
  'harnesses/opencode',
  '.kortix/opencode',
] as const;

/** One fixed config folder of {@link CONFIG_FOLDERS}. */
export type ConfigFolder = (typeof CONFIG_FOLDERS)[number];

/** The root files that are config by name (projects/config-source/config-paths.ts, class `convention`). */
export const CONFIG_ROOT_FILES: readonly string[] = ['AGENTS.md', 'CLAUDE.md'];

/** The manifest names: `<stem>.yaml`, `<stem>.yml`, `<stem>.toml` of `manifestPath`, and the root `kortix.yaml` / `kortix.yml`. */
export function manifestNames(manifestPath: string | null | undefined): string[] {
  const stem = (configRelativePath(manifestPath?.trim() || 'kortix.yaml') ?? 'kortix.yaml').replace(/\.(toml|ya?ml)$/i, '');
  return [`${stem}.yaml`, `${stem}.yml`, `${stem}.toml`, 'kortix.yaml', 'kortix.yml'];
}

/**
 * A repository path as a file read opens it: empty and `.` segments dropped
 * (`memory//a`, `./memory/a`, `memory/./a`, `memory/a/` → `memory/a`), and
 * nothing else. The one normalizer of the git store (`normalizeTreePath`,
 * projects/git/mirror.ts, which re-exports it), of the config volume's reads
 * (`volumeReadPath`, projects/config-volume/index.ts) and of the AD49 walk
 * and the release builder ({@link openedPath}). Each caller refuses a leading
 * `/` and `..` itself.
 */
export function canonicalTreePath(input: string): string {
  return input.split('/').filter((segment) => segment !== '' && segment !== '.').join('/');
}

/** A value that names no repository path: a URL, an `npm:` pin, any other `scheme:` value. */
export const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The repository path a file read opens for `value`, a manifest key's value:
 * {@link canonicalTreePath}, so `memory//job.yaml`, `./memory/job.yaml`,
 * `memory/./job.yaml` and `memory/job.yaml/` open `memory/job.yaml`. Space
 * around it is trimmed, as `safeRepoPath` (prompt files, tools) and the
 * Dockerfile reader (`sanitizeRelPath`) trim it. `?` and `#` are kept: no
 * store cuts a path there. Null for a value no store opens: a URL or other
 * `scheme:` value, a leading `/`, a `..` segment.
 *
 * The one resolver of a path a manifest key names (Drive-style Access Plan
 * A4.9 round 6): the AD49 check of a config change and of the switch
 * (projects/config-source/config-paths.ts, which re-exports it) and the
 * release builder's package sources and skill folders
 * (config-releases/release-tree.ts). So the builder never takes a path the
 * check did not name: `memory#x` opens `memory#x`, never `memory/`.
 */
export function openedPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || URI_SCHEME.test(trimmed) || trimmed.startsWith('/')) return null;
  const path = canonicalTreePath(trimmed);
  return path && !path.split('/').includes('..') ? path : null;
}

/**
 * The repository-relative form of `path`: leading `/` and `./` removed.
 * Null for a path that names no file (`''`, `'/'`) or climbs (`..`).
 */
export function configRelativePath(path: string): string | null {
  const trimmed = path.replace(/^(?:\.?\/)+/, '');
  if (!trimmed || trimmed.endsWith('/')) return null;
  if (trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return trimmed;
}

/**
 * The fixed config folder `path` is in, or that `path` names itself (a file
 * named `agents` stands where the agents folder is); null for any other path.
 */
export function configFolderOf(path: string): ConfigFolder | null {
  const p = configRelativePath(path);
  if (!p) return null;
  return CONFIG_FOLDERS.find((folder) => p === folder || p.startsWith(`${folder}/`)) ?? null;
}

/**
 * Why a `manifest_path` that a request writes is refused, or null: the one
 * check of every route that writes it (`PATCH /v1/workspaces/:id`,
 * `PATCH /v1/projects/:id`, `POST /v1/projects`,
 * `POST /v1/projects/link-repository`). A stored value is never checked
 * again. Refused:
 * - a path that no config read can open: an absolute path, a `\`, a control
 *   character (a config change refuses it in a path,
 *   `CONFIG_PATH_CONTROL_CHARACTER`), `..` anywhere (the readers refuse it,
 *   `normalizeTreePath`), a trailing `/`, an empty or `.` segment;
 * - a manifest inside a fixed config folder ({@link CONFIG_FOLDERS}, from
 *   the repository root): a root there would make the folder's files the
 *   root's own.
 * A leading `./` is allowed: the caller stores {@link configRelativePath}
 * of the value. The file name and extension are free.
 */
export function manifestPathRefusal(path: string): string | null {
  if (path.startsWith('/')) return 'manifest_path is relative to the repository root: it does not start with "/".';
  if (path.includes('\\')) return 'manifest_path separates folders with "/", never "\\".';
  if (CONFIG_PATH_CONTROL_CHARACTER.test(path)) return 'manifest_path holds no control character.';
  if (path.includes('..')) return 'manifest_path holds no "..".';
  if (path.endsWith('/')) return 'manifest_path names a file: it does not end with "/".';
  const relative = configRelativePath(path);
  if (!relative) return 'manifest_path holds no empty or "." segment.';
  const folder = relative.split('/').slice(0, -1);
  const inside = CONFIG_FOLDERS.find((fixed) => fixed.split('/').every((segment, i) => folder[i] === segment));
  return inside ? `manifest_path is inside the config folder "${inside}/": put the manifest at the repository root or in a folder that is not a config folder.` : null;
}
