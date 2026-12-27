// Which of a person's own files a session's agent sees (Drive-style Access
// Plan A5.5, decisions AD24, AD25, AD84). Pure, so the rules are tested
// without a database.
//
// With `path_access` on, a session a person starts with an agent sees the
// agent's view, and of the person's own folder (`/Users/<name>`) only what the
// person adds (AD84, superseding AD12): none of it by default, all of it, or
// some of its files and folders (AD24): the session's file scope. My Kortix
// acts as its person and sees the whole folder by default. The scope narrows
// only the person's own folder, never the agent's own view: a folder shared
// with the agent stays mounted, whatever the scope says.
//
// - Unset (no `file_scope` in the session's metadata): the whole own folder.
// - A list: only those paths, relative to the own folder. A picked folder
//   mounts at `/drives/me/<path>`; a picked file arrives in the box as a copy
//   at the same path, and the box's daemon saves it back through the Kortix
//   API (drives/sync.ts), with the same check every Files write takes.
// - An empty list: none of the person's files.
//
// Files access for the session's own credential follows the same scope
// (`narrowOwnFolderGrants`): the person's level on a picked path, none
// anywhere else in their folder.
//
// The person's memory folder (`/Users/<name>/Memory`) is never narrowed
// (`withOwnMemory`, AD25 clarification): personal memory works in every
// session the person runs.

import { conflictOriginal, normalizeDrivePath } from './access';
import { type FolderGrant, MEMORY_DIR_NAME, pathWithinFolder } from './folders';

/** The session metadata key that holds its file scope (server-managed: session-metadata-keys.ts). */
export const FILE_SCOPE_METADATA_KEY = 'file_scope';

/**
 * Where the scope came from: the create's own `file_scope`, the person's saved
 * default for the agent, the session that started this one (`parent`), or
 * the rule for a create that chose nothing (`agent_view`, AD84: the agent's
 * view only, none of the person's files).
 */
export type FileScopeSource = 'session' | 'default' | 'parent' | 'agent_view';

/**
 * Session metadata without a rule-made scope (`from: 'agent_view'`, AD84):
 * the create of a session that named no agent stores it before the agent is
 * known, and a session whose agent resolves to My Kortix sees the whole
 * folder, as its person does. A scope anyone chose stays.
 */
export function withoutAgentViewScope<T extends Record<string, unknown>>(metadata: T | undefined): T | undefined {
  const raw = metadata?.[FILE_SCOPE_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || (raw as Record<string, unknown>).from !== 'agent_view') return metadata;
  const { [FILE_SCOPE_METADATA_KEY]: _rule, ...rest } = metadata!;
  return rest as T;
}

/** The stored shape: `paths` relative to the own folder, normalized and sorted. */
export interface StoredFileScope {
  paths: string[];
  from: FileScopeSource;
  /** Only on a session of one goal: that goal's folder, `Goals/<slug>` (`withGoalFolder`). */
  goal_folder?: string;
}

/** The folder of the person's own folder the goal service makes each goal's folder in (goals/service.ts). */
export const GOALS_DIR_NAME = 'Goals';

/**
 * The picks as stored: each path relative to the own folder, without a
 * leading or trailing slash (`notes/` is `notes`), no `.` or `..` segment;
 * duplicates dropped, sorted. `invalid` names the first path that cannot be one.
 */
export function normalizeFileScope(raw: readonly string[]): { paths: string[] } | { invalid: string } {
  const out = new Set<string>();
  for (const value of raw) {
    const path = normalizeDrivePath(value);
    if (!path || path === '/') return { invalid: value };
    out.add(path.slice(1));
  }
  return { paths: [...out].sort(byText) };
}

/** The value a session's metadata stores for `paths` (already normalized). */
export function fileScopeMetadata(paths: readonly string[], from: FileScopeSource): StoredFileScope {
  return { paths: [...paths], from };
}

/**
 * The session's file scope from its metadata: the picked paths, or null for
 * the whole own folder. A stored path that does not normalize is dropped,
 * never widened into its folder.
 */
export function sessionFileScope(metadata: unknown): string[] | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.[FILE_SCOPE_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const paths = (raw as Record<string, unknown>).paths;
  if (!Array.isArray(paths)) return null;
  const kept = paths.filter((p): p is string => typeof p === 'string');
  const normalized = kept.flatMap((p) => {
    const one = normalizeFileScope([p]);
    return 'paths' in one ? one.paths : [];
  });
  return [...new Set(normalized)].sort(byText);
}

/**
 * `wanted` cut to `allowed` (both relative to the own folder; `wanted` null is
 * the whole folder): each wanted path inside an allowed one stays, and each
 * allowed path inside a wanted folder stays. A session started from inside
 * another never sees more of the person's files than the one that started it.
 */
export function withinScope(wanted: readonly string[] | null, allowed: readonly string[]): string[] {
  if (wanted === null) return [...allowed];
  const out = new Set<string>();
  for (const w of wanted) {
    for (const a of allowed) {
      if (pathWithinFolder(`/${w}`, `/${a}`)) out.add(w);
      else if (pathWithinFolder(`/${a}`, `/${w}`)) out.add(a);
    }
  }
  return [...out].sort(byText);
}

/**
 * AD25 clarification (2026-12-13): a session a person runs always reaches
 * their memory folder, `/Users/<name>/Memory` (`MEMORY_DIR_NAME`), to read
 * and write, whatever its file scope says, `[]` included. Personal memory
 * keeps working; the file scope narrows only the rest of the person's
 * files. This is the one place the rule lives: every narrowing (Files
 * access, the mount plan) reads the scope through it. The stored scope
 * keeps only what the person picked.
 *
 * Returns `paths` with the memory folder added; a pick inside it is covered
 * by it and dropped.
 */
export function withOwnMemory(paths: readonly string[]): string[] {
  const kept = paths.filter((p) => !pathWithinFolder(`/${p}`, `/${MEMORY_DIR_NAME}`));
  return [...kept, MEMORY_DIR_NAME].sort(byText);
}

/**
 * AD25 clarification (2026-12-13, goals): the goal's folder belongs to the goal
 * the narrowed chat created, not to the person's other files. A session of one
 * goal (its owner, its verifier, a successor or a new owner) always reaches
 * that goal's own folder, `/Users/<name>/Goals/<slug>`, to read and write,
 * whatever its file scope says, as it reaches Memory (`withOwnMemory`). No
 * other session gets it: not the chat that started the goal, not a child of a
 * goal session (a child is cut to its parent's picks only), not a session of
 * another goal. This is the one place the rule lives: Files access and the
 * mount plan read the scope through it.
 *
 * Only the server names the folder: the goal service, when it creates a
 * session of that goal (`CreateSessionCommand.fileScopeGoalFolder`). The
 * create stores it beside the picks (`StoredFileScope.goal_folder`, under the
 * server-managed `file_scope` key); a creator's own `file_scope` metadata
 * gives way to the decision (session-lifecycle/file-scope.ts).
 *
 * Returns `paths` with `goalFolder` added; a pick inside it is covered by it
 * and dropped. `goalFolder` null (a session of no goal): `paths` unchanged.
 */
export function withGoalFolder(paths: readonly string[], goalFolder: string | null): string[] {
  if (!goalFolder) return [...paths];
  const kept = paths.filter((p) => !pathWithinFolder(`/${p}`, `/${goalFolder}`));
  return [...kept, goalFolder].sort(byText);
}

/** A goal's own folder as a scope names it: exactly `Goals/<slug>`, normalized; null for any other value. */
export function goalScopeFolder(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const one = normalizeFileScope([value]);
  if (!('paths' in one) || one.paths.length !== 1) return null;
  const path = one.paths[0]!;
  const [dir, slug, ...rest] = path.split('/');
  return dir === GOALS_DIR_NAME && slug && rest.length === 0 ? path : null;
}

/** The goal folder a session of that goal keeps (`withGoalFolder`), from its stored scope; null for every other session. */
export function sessionGoalFolder(metadata: unknown): string | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.[FILE_SCOPE_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return goalScopeFolder((raw as Record<string, unknown>).goal_folder);
}

/**
 * The grants with the person's own folder narrowed to `paths` (relative to
 * `own`), plus their memory folder (`withOwnMemory`): the grant Kortix made
 * for the person on their folder becomes one grant per picked path, at the
 * same level (a picked file is a folder of one, `grantCovers`). Every other
 * grant stays, a share with the agent inside the folder included (AD24: the
 * agent's own view is unchanged).
 */
export function narrowOwnFolderGrants(grants: readonly FolderGrant[], own: string, userId: string, paths: readonly string[]): FolderGrant[] {
  const out: FolderGrant[] = [];
  const scope = withOwnMemory(paths);
  for (const g of grants) {
    const ownGrant = g.path === own && g.principalType === 'user' && g.principalId === userId && g.source === 'system';
    if (!ownGrant) {
      out.push(g);
      continue;
    }
    for (const rel of scope) out.push({ path: `${own}/${rel}`, level: g.level, principalType: 'user', principalId: userId, source: 'system' });
  }
  return out;
}

/** The picks split by what they are on the drive: folders mount, files arrive as copies. */
export interface OwnPicks {
  folders: string[];
  files: string[];
  /** Picks the drive does not hold (deleted or moved since): named in the plan's skipped list. */
  missing: string[];
}

/**
 * Split `paths` by `kindOf` (each path relative to the own folder). A pick
 * inside a picked folder is covered by it and dropped: the folder's mount
 * shows it already. The memory folder (`withOwnMemory`) and the session's goal
 * folder (`withGoalFolder`) mount even before their first file: the mount
 * makes them.
 */
export function splitOwnPicks(paths: readonly string[], kindOf: (rel: string) => 'file' | 'dir' | null, goalFolder: string | null = null): OwnPicks {
  const picks: OwnPicks = { folders: [], files: [], missing: [] };
  const made = (p: string) => p === MEMORY_DIR_NAME || (goalFolder !== null && p === goalFolder);
  const kinds = new Map(paths.map((p) => [p, kindOf(p) ?? (made(p) ? 'dir' : null)] as const));
  const folders = paths.filter((p) => kinds.get(p) === 'dir');
  const covered = (p: string) => folders.some((f) => f !== p && pathWithinFolder(`/${p}`, `/${f}`));
  for (const p of paths) {
    const kind = kinds.get(p);
    if (!kind) picks.missing.push(p);
    else if (covered(p)) continue;
    else if (kind === 'dir') picks.folders.push(p);
    else picks.files.push(p);
  }
  return picks;
}

/**
 * The person's picked single files that a box holds as copies of the drive,
 * recorded on the sandbox row (`driveCopies`). Its daemon pulls them into
 * `mountPath` and pushes each change back through the drive-sync routes.
 */
export interface RecordedDriveCopies {
  driveId: string;
  /** Where the copies live in the box: the person's folder's place, `/drives/me`. */
  mountPath: string;
  /** The person's own folder on the drive. */
  subdir: string;
  /** The picked files, relative to `subdir`. */
  files: string[];
  readOnly: boolean;
}

export const DRIVE_COPIES_METADATA_KEY = 'driveCopies';

/** The copies a sandbox row records, or null. */
export function recordedDriveCopies(metadata: unknown): RecordedDriveCopies | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.[DRIVE_COPIES_METADATA_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.driveId !== 'string' || typeof c.mountPath !== 'string' || typeof c.subdir !== 'string' || !Array.isArray(c.files)) return null;
  const files = c.files.filter((f): f is string => typeof f === 'string');
  if (!files.length) return null;
  return { driveId: c.driveId, mountPath: c.mountPath, subdir: c.subdir, files, readOnly: c.readOnly === true };
}

/**
 * May the box read (or write) drive path `path` through its copies? Exactly a
 * copied file; for a write also a conflict copy of one beside it (the daemon
 * keeps both versions when the file changed on both sides, engine.ts
 * `keepBoth`, trap T33). Nothing else in the person's folder.
 */
export function copyAllows(copies: RecordedDriveCopies | null, driveId: string, path: string, need: 'read' | 'write'): boolean {
  if (!copies || copies.driveId !== driveId) return false;
  if (need === 'write' && copies.readOnly) return false;
  const file = (rel: string) => `${copies.subdir}/${rel}`;
  if (copies.files.some((rel) => file(rel) === path)) return true;
  const original = conflictOriginal(path);
  return !!original && copies.files.some((rel) => file(rel) === original);
}

/**
 * May the box list drive folder `dir` through its copies? The person's folder
 * and each folder on the way to a copied file: the listing shows only what
 * {@link copyAllows} reads (`copyListed`).
 */
export function copyShowsDir(copies: RecordedDriveCopies | null, driveId: string, dir: string): boolean {
  if (!copies || copies.driveId !== driveId) return false;
  return copies.files.some((rel) => pathWithinFolder(`${copies.subdir}/${rel}`, dir) && pathWithinFolder(dir, copies.subdir));
}

/** A listed entry the box may see through its copies: a copied file, a conflict copy of one, or a folder on the way to one. */
export function copyListed(copies: RecordedDriveCopies, driveId: string, entry: { path: string; type: string }): boolean {
  if (entry.type === 'dir') return copyShowsDir(copies, driveId, entry.path);
  return entry.type === 'file' && copyAllows(copies, driveId, entry.path, 'read');
}

/** Code-point order: the same on every server, whatever its locale. */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
