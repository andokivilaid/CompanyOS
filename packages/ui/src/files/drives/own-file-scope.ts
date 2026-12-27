/**
 * Which of a person's own files (their folder `/Users/<name>`) a session sees,
 * with `path_access` on (Drive-style Access Plan A6.7, decisions AD25 and
 * AD84): the value the session settings menu sends as `file_scope` and the
 * agent page saves as the person's default (`useSetAgentFileScope`). With no
 * choice and no saved default a session sees none of them; My Kortix, which
 * acts as its person, sees all of them.
 *
 * `null` is the whole folder, `[]` none of it, a list the picked paths,
 * relative to the folder (`notes`, `plan.md`). A picked folder covers what is
 * in it. The `Memory` folder stays in every scope, so it is never a pick.
 */

/** `null` the whole folder, `[]` none of it, else the picked paths. */
export type FileScope = string[] | null;

export type FileScopeKind = 'all' | 'none' | 'pick';

/** The person's memory folder: in every scope (the API's `MEMORY_DIR_NAME`). */
export const MEMORY_FOLDER = 'Memory';

/** The most paths one scope names (`FILE_SCOPE_MAX_PATHS` in `@kortix/api-contract`). */
export const FILE_SCOPE_MAX_PATHS = 100;

export function fileScopeKind(scope: FileScope): FileScopeKind {
  if (scope === null) return 'all';
  return scope.length === 0 ? 'none' : 'pick';
}

const trimSlashes = (path: string) => path.replace(/^\/+|\/+$/g, '');

/**
 * `entryPath` (a Files path, with or without its leading `/`) relative to the
 * person's own folder, or null when it is the folder itself or outside it.
 */
export function ownRelativePath(personalFolder: string, entryPath: string): string | null {
  const folder = trimSlashes(personalFolder);
  const path = trimSlashes(entryPath);
  if (!folder || !path.startsWith(`${folder}/`)) return null;
  const rel = path.slice(folder.length + 1);
  return rel && !rel.split('/').some((part) => part === '' || part === '.' || part === '..') ? rel : null;
}

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** `rel` is picked, or inside a picked folder. */
export function coveredByPicks(picks: readonly string[], rel: string): boolean {
  return picks.some((pick) => within(rel, pick));
}

/** `rel` is the Memory folder or inside it: every scope keeps it. */
export function isMemoryPath(rel: string): boolean {
  return within(rel, MEMORY_FOLDER);
}

/**
 * The picks after `rel` is toggled. Picking a folder drops the picks inside
 * it (the folder covers them); Memory is never a pick. Sorted, as the API
 * stores them.
 */
export function togglePick(picks: readonly string[], rel: string): string[] {
  if (isMemoryPath(rel)) return [...picks];
  if (picks.includes(rel)) return picks.filter((pick) => pick !== rel);
  return [...picks.filter((pick) => !within(pick, rel)), rel].sort();
}

/**
 * The own-files scope a started session runs with, from its metadata
 * (`file_scope.paths`, stored by the create, decision AD84): `null` the whole
 * folder (also a session stored without one), `[]` none, else the paths.
 * The API's `sessionFileScope` reads the same key.
 */
export function sessionOwnFileScope(metadata: Record<string, unknown> | null | undefined): FileScope {
  const raw = metadata?.file_scope;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const paths = (raw as Record<string, unknown>).paths;
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : null;
}
