/**
 * An artifact shared from `/Project` before Kortix owned the folder, in a
 * workspace with one tree (`config_one_tree`): its row still names the old
 * place. It is read where the switch put the files (projects/one-tree/paths.ts
 * `destinationOf`): `/Memory`, an ordinary Files folder, or the config volume,
 * shown as `/Config/<path>`. There it is read-only, has no history of its own,
 * and shows at the caller's level on the config path. The row carries that
 * level (`level`): each file of a folder is listed and read only where the
 * caller reads it in Files, and a row without it opens nothing.
 */
import { createHash } from 'node:crypto';
import { pathWithinFolder } from '../drives/folders';
import { DriveStorageError } from '../drives/volumes';
import { CONFIG_TREE_ROOT, type PathLevel } from '../iam/path-access';
import { destinationOf, findConfigVolume, readConfigFileBytes, readConfigTree, RepoFileNotFoundError } from '../projects/surface';

/** The caller's level at a `/Config` path; only with one tree on. */
export type MovedLevel = (path: string) => Promise<PathLevel>;

/** Where `row` is with one tree. */
export function movedArtifact<R extends { root: string }>(row: R, level: MovedLevel): R & { level?: MovedLevel } {
  const to = destinationOf(row.root);
  if (!to) return row;
  return { ...row, level, root: to.store === 'files' ? to.path : to.path ? `${CONFIG_TREE_ROOT}/${to.path}` : CONFIG_TREE_ROOT };
}

/** The config path of a moved artifact's folder (`''`: the whole tree), or null for one in Files. */
const configFolder = (root: string): string | null => (pathWithinFolder(root, CONFIG_TREE_ROOT) ? root.slice(CONFIG_TREE_ROOT.length + 1) : null);
export const onConfigVolume = (row: { root: string }): boolean => configFolder(row.root) !== null;

interface MovedRow {
  projectId: string;
  root: string;
  entry: string;
  folder: boolean;
  /** The caller's level ({@link movedArtifact}). Absent: nobody asked, so nothing opens. */
  level?: MovedLevel;
}

/** Whether the caller reads config path `path` in Files. "Can list" shows a name and no content. */
async function reads(row: MovedRow, path: string): Promise<boolean> {
  const level = row.level ? await row.level(`${CONFIG_TREE_ROOT}/${path}`) : 'none';
  return level === 'read' || level === 'write' || level === 'manage';
}

const gone = () => new DriveStorageError(404, 'File not found');

async function volumeOf(row: MovedRow) {
  const cv = await findConfigVolume(row.projectId);
  if (!cv?.head) throw gone();
  return { cv, head: cv.head };
}

/** One file of the artifact as it is now. */
export async function readMovedFile(row: MovedRow, rel: string): Promise<Uint8Array<ArrayBuffer>> {
  const { cv, head } = await volumeOf(row);
  const folder = configFolder(row.root);
  const path = folder ? `${folder}/${rel}` : rel;
  if (!(await reads(row, path))) throw gone();
  try {
    return new Uint8Array(await readConfigFileBytes(cv, path, { at: head }));
  } catch (err) {
    if (err instanceof RepoFileNotFoundError) throw gone();
    throw err;
  }
}

/** The artifact's files, relative to its folder. */
export async function listMovedFiles(row: MovedRow): Promise<Array<{ path: string; size: number; revision: string }>> {
  let paths = [row.entry];
  if (row.folder) {
    const { cv, head } = await volumeOf(row);
    const prefix = configFolder(row.root) ? `${configFolder(row.root)}/` : '';
    const inside = (await readConfigTree(cv, { at: head })).map((e) => e.path).filter((path) => path.startsWith(prefix));
    const readable = await Promise.all(inside.map((path) => reads(row, path)));
    paths = inside.filter((_, i) => readable[i]).map((path) => path.slice(prefix.length));
  }
  const files = await Promise.all(
    paths.map(async (path) => {
      const bytes = await readMovedFile(row, path);
      return { path, size: bytes.byteLength, revision: createHash('sha256').update(bytes).digest('hex') };
    }),
  );
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
