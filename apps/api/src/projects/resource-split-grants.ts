/**
 * Decision AD91: nobody gains or loses access when the split moves an entry
 * out of the file that declared it (`kortix.yaml`, or a file it imports) into
 * its own file (`agent-split-plan.ts` `moves`). Each new file gives every
 * person, team, agent and general access audience that reached the entry's
 * old file at least the level they had there.
 *
 * The rule, over the project's config rows read BEFORE the split saves (a
 * save's grant upkeep deletes the rows of a file the split removes):
 * - a row whose path covers the old file's level tree path but not the new
 *   file's is copied onto the new file's grant path, at its level, for the
 *   same principal (`source = 'system'`: a later seed leaves it alone);
 * - unless that principal already reaches the new path at that level or
 *   above (a row on `/Config`, or the seed's row on `/Config/triggers`).
 * Rows that cover both paths (`/Config`) already reach the new file. A
 * "Can list" row (decision AD82) is copied as a general row is, at list:
 * never wider, and never where its audience reaches the new path already.
 *
 * Where the copies stand:
 * - a collection folder (`/Config/triggers`, `/Config/app-configs`, …) that
 *   held no file before the split, and receives entries only from the root
 *   manifest, takes every row that reached the root: the folder stands where
 *   `kortix.yaml` stood for its entries, and an entry made there later takes
 *   that level, as it took `kortix.yaml`'s. Also with no entry to move: a
 *   workspace switched before AD91 then keeps that level for its first
 *   trigger, app, …;
 * - in any other folder (it already held files, or it also receives an entry
 *   from another file such as `team.yaml`), each moved entry takes the rows
 *   of its own old file on its own file (`/Config/triggers/<slug>.yaml`,
 *   `/Config/connectors/<slug>/connector.yaml`: never the connector's folder,
 *   whose other files the old row never reached), so no other file there
 *   gains a read: a person who read only `kortix.yaml` does not read a
 *   trigger that came from `team.yaml`.

 * Writes stay as they were: the new files are section files (decision AD29),
 * so a write in them asks the same section actions (`project.connector.write`,
 * `project.trigger.create`, …) that the same write in `kortix.yaml` asked.
 * This module keeps what the rows give: the read of each file.
 *
 * {@link planResourceGrantCopies} is pure; {@link copyResourceGrants} writes
 * the planned rows inside the project's config grant lock.
 */
import { RESOURCE_COLLECTIONS, RESOURCE_FILE_FOLDERS, type ResourceCollection, manifestRootDir } from '@kortix/manifest-schema';
import { type FolderGrant, type FolderLevel, pathWithinFolder } from '../drives/folders';
import { CONFIG_TREE, type ConfigGeneralPrincipalType, type GeneralAccessRow, type GeneralListRow, levelTreePath, setConfigGrant, treePath, withConfigGrantLock } from '../iam/path-access';
import type { ResourceMove } from './agent-split-plan';

/** A row's level: a content level, or "Can list" (AD82), which names and opens nothing. */
type CopyLevel = FolderLevel | 'list';

const RANK: Record<CopyLevel, number> = { list: 1, read: 2, write: 3, manage: 4 };

/** A config row's principal as the grant store names it: a person, a team, an agent, or a general audience. */
export interface CopyPrincipal {
  type: FolderGrant['principalType'] | ConfigGeneralPrincipalType;
  id: string;
}

/** One row to write: `principal` gets `level` on tree path `path` (`list`: a general audience's "Can list" row, AD82). */
export interface GrantCopy {
  path: string;
  principal: CopyPrincipal;
  level: CopyLevel;
}

/** The project's config rows as `listConfigRows` (iam/path-access.ts) reads them. */
export interface ConfigRowsRead {
  grants: readonly Pick<FolderGrant, 'path' | 'level' | 'principalType' | 'principalId'>[];
  general: readonly Pick<GeneralAccessRow, 'path' | 'level' | 'audience' | 'roleId'>[];
  /** The "Can list" rows (AD82): copied as the general rows are, at list, never wider. Absent: none. */
  listed?: readonly Pick<GeneralListRow, 'path' | 'audience' | 'roleId'>[];
}

/**
 * The tree path a moved entry's grants stand on ({@link planResourceGrantCopies}):
 * the collection's folder when `fresh`, else the entry's own file. For a
 * connector that is `connectors/<slug>/connector.yaml`, never its folder: the
 * folder may hold other files (an OpenAPI spec), which the row on the old
 * file never reached.
 */
export function moveGrantPath(move: ResourceMove, root: string, fresh: boolean): string {
  return fresh ? collectionTree(move.key, root) : treePath(move.to, root);
}

/**
 * Whether the version before the split held no file in collection `key`'s
 * folder (`held`: every path under the one-file folders at that version),
 * but the files the split moves into it.
 */
export function folderFresh(key: ResourceMove['key'], root: string, held: Iterable<string>, moves: readonly ResourceMove[]): boolean {
  const folder = `${manifestRootDir(root)}${RESOURCE_FILE_FOLDERS[key]}/`;
  const own = new Set(moves.filter((m) => m.key === key).map((m) => m.to));
  for (const path of held) if (path.startsWith(folder) && !own.has(path)) return false;
  return true;
}

/** The rows to copy for `moves` (module doc). PURE. Each (path, principal) once, at the best level asked. */
export function planResourceGrantCopies(input: {
  projectId: string;
  root: string;
  moves: readonly ResourceMove[];
  rows: ConfigRowsRead;
  /** Every path under the one-file folders before the split ({@link folderFresh}). */
  held: Iterable<string>;
}): GrantCopy[] {
  const { root, moves } = input;
  const held = [...input.held];
  const audience = (r: { audience: 'workspace' | 'role'; roleId: string | null }): CopyPrincipal =>
    r.audience === 'workspace' ? { type: 'project', id: input.projectId } : { type: 'role', id: r.roleId ?? '' };
  const rows: Array<{ path: string; level: CopyLevel; principal: CopyPrincipal }> = [
    ...input.rows.grants.map((g) => ({ path: g.path, level: g.level, principal: { type: g.principalType, id: g.principalId } })),
    ...input.rows.general.map((r) => ({ path: r.path, level: r.level, principal: audience(r) })),
    ...(input.rows.listed ?? []).map((r) => ({ path: r.path, level: 'list' as const, principal: audience(r) })),
  ];
  const keyOf = (p: CopyPrincipal) => `${p.type}:${p.id}`;
  const out = new Map<string, GrantCopy>();
  /** Every row that reaches tree path `from` lands on `to`, unless its principal reaches `to` at that level already. */
  const copy = (from: string, to: string) => {
    for (const row of rows) {
      if (!pathWithinFolder(from, row.path) || pathWithinFolder(to, row.path)) continue;
      const who = keyOf(row.principal);
      if (rows.some((r) => keyOf(r.principal) === who && pathWithinFolder(to, r.path) && RANK[r.level] >= RANK[row.level])) continue;
      const at = `${to}\u0000${who}`;
      const had = out.get(at);
      if (!had || RANK[row.level] > RANK[had.level]) out.set(at, { path: to, principal: row.principal, level: row.level });
    }
  };
  const rootTree = levelTreePath(root, root);
  for (const key of RESOURCE_COLLECTIONS) {
    const keyMoves = moves.filter((m) => m.key === key);
    // The folder takes the root's rows only when every entry it receives comes from the root.
    const fresh = folderFresh(key, root, held, moves) && keyMoves.every((m) => m.from === root);
    if (fresh) copy(rootTree, collectionTree(key, root));
    else for (const move of keyMoves) copy(levelTreePath(move.from, root), moveGrantPath(move, root, false));
  }
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : keyOf(a.principal) < keyOf(b.principal) ? -1 : 1));
}

/** The tree path of collection `key`'s folder: `/Config/triggers`, `/Config/app-configs`. */
function collectionTree(key: ResourceCollection, root: string): string {
  return `${CONFIG_TREE.config}/${manifestRootDir(root)}${RESOURCE_FILE_FOLDERS[key]}`;
}

/** Write `copies` inside the project's config grant lock: each replaces a lower row of its principal on its path. Returns how many it wrote. */
export async function copyResourceGrants(accountId: string, projectId: string, copies: readonly GrantCopy[]): Promise<number> {
  if (copies.length === 0) return 0;
  await withConfigGrantLock(projectId, async () => {
    for (const copy of copies) {
      await setConfigGrant({ accountId, projectId, path: copy.path, principal: copy.principal, level: copy.level, source: 'system', grantedBy: null });
    }
  });
  return copies.length;
}
