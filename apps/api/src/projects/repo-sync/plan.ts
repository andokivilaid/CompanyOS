/**
 * The rules of GitHub sync, as pure functions: what happens to each path when
 * the repository and Kortix are compared with the last state both held.
 *
 * Every path is decided on its own, from three copies: `base` (the last state
 * both sides held), `git` (the default branch) and `kortix` (the config volume
 * or the `/Project` folder). One side changed: its copy goes to the other.
 * Both hold the same copy: nothing happens, whoever wrote it. That last rule
 * is the loop guard: a change the sync carried over is equal on both sides at
 * the next pass, so it never travels back.
 */
import { createHash } from 'node:crypto';
import ignore, { type Ignore } from 'ignore';
import { workspaceFolderOf } from '../../drives/project-folder';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { projectFolderPath } from '../config-volume/project-folder-paths';

export type SyncSide = 'config' | 'folder';
export type FileMode = '100644' | '100755';

/** One side's copy of a file: the git blob id of its bytes, and its mode. */
export interface Copy {
  oid: string;
  mode: FileMode;
}

/**
 * The three copies of one path; null: no file there. A path with no state on
 * record has no `base`, so a file only one side holds is new on the other: a
 * missing file is never read as a deletion.
 */
export interface PathCopies {
  base: Copy | null;
  git: Copy | null;
  kortix: Copy | null;
}

/**
 * What happens to one path. `conflict`: both sides changed it to different
 * files, so the caller merges their lines or keeps the newer one.
 * `edit_kept`: one side deleted the file and the other edited it.
 */
export type Decision =
  | { kind: 'same' }
  | { kind: 'to_git'; editKept?: true }
  | { kind: 'to_kortix'; editKept?: true }
  | { kind: 'conflict' };

export const sameCopy = (a: Copy | null, b: Copy | null): boolean => (a === null || b === null ? a === b : a.oid === b.oid && a.mode === b.mode);

export function decide({ base, git, kortix }: PathCopies): Decision {
  if (sameCopy(git, kortix)) return { kind: 'same' };
  const gitChanged = !sameCopy(git, base);
  const kortixChanged = !sameCopy(kortix, base);
  if (!kortixChanged) return { kind: 'to_kortix' };
  if (!gitChanged) return { kind: 'to_git' };
  if (git === null) return { kind: 'to_git', editKept: true };
  if (kortix === null) return { kind: 'to_kortix', editKept: true };
  return { kind: 'conflict' };
}

/** The git blob id of `bytes`: what `git hash-object` prints. */
export function blobOid(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

// ─── The path of a `/Project` file in the repository ────────────────────────

const MEMORY_ROOT = `${workspaceFolderOf({ oneTree: true }).dir}/`;

/** Where a folder path of the repository is in Files: in `/Project`, or with one tree in `/Memory` (`memory/` alone is a folder path then). */
export const folderPathOf = (path: string, { oneTree }: { oneTree: boolean }): string =>
  oneTree ? `${MEMORY_ROOT}${path.slice('memory/'.length)}` : projectFolderPath(path).drivePath;

/**
 * The repository path of a file in `/Project` (one tree: `/Memory`): the
 * reverse of {@link folderPathOf}. Null for a file no repository path lands on (a file
 * directly in `/Project/Apps`, a `/Project/memory` folder beside `Memory`).
 */
export function repositoryPath(drivePath: string, { oneTree }: { oneTree: boolean } = { oneTree: false }): string | null {
  if (oneTree) return drivePath.startsWith(MEMORY_ROOT) && drivePath.length > MEMORY_ROOT.length ? `memory/${drivePath.slice(MEMORY_ROOT.length)}` : null;
  const root = `${PROJECT_FOLDER_DIR}/`;
  if (!drivePath.startsWith(root)) return null;
  const inside = drivePath.slice(root.length);
  const [first, ...rest] = inside.split('/');
  const folder = first === PROJECT_FOLDER_MEMORY_DIR ? 'memory' : first === PROJECT_FOLDER_APPS_DIR ? 'apps' : null;
  const path = folder ? [folder, ...rest].join('/') : inside;
  return projectFolderPath(path).drivePath === drivePath ? path : null;
}

/** The folders a path lies in, outermost first: of a repository path, or of a Drive path (`/a/b/c`: `/a`, `/a/b`). */
export function foldersAbove(path: string): string[] {
  const out: string[] = [];
  for (let at = path.indexOf('/', 1); at > 0; at = path.indexOf('/', at + 1)) out.push(path.slice(0, at));
  return out;
}

// ─── A delete of many files ─────────────────────────────────────────────────

/** A delete that waits for a person: at least this many files… */
export const LARGE_DELETE_FILES = 10;
/** …and at least this share of the files the sync keeps equal on that side. */
export const LARGE_DELETE_SHARE = 0.3;

export interface Deletion {
  path: string;
  /** The content that goes: a file that only moved has the same content at another path. */
  oid: string;
}

export interface LargeDelete {
  paths: string[];
  digest: string;
}

/**
 * The delete one side made, when it is large enough to wait for a person:
 * null when it goes through. A file whose content is still on that side at
 * another path (`present`) was moved, not deleted, and does not count.
 */
export function largeDelete(deletions: readonly Deletion[], present: ReadonlySet<string>, total: number): LargeDelete | null {
  const gone = deletions.filter((d) => !present.has(d.oid)).map((d) => d.path);
  if (gone.length < LARGE_DELETE_FILES || gone.length < total * LARGE_DELETE_SHARE) return null;
  const paths = deletions.map((d) => d.path).sort();
  return { paths, digest: digestOf(paths) };
}

/** A short digest of a list of strings, whatever their order. */
export function digestOf(values: readonly string[]): string {
  return createHash('sha256').update([...values].sort().join('\0')).digest('hex').slice(0, 32);
}

// ─── Files that stay in Kortix ──────────────────────────────────────────────

/** Never sent to the repository, whatever its `.gitignore` says: what tools leave behind. */
const ALWAYS_IGNORED = ['node_modules/', '.DS_Store'];

/**
 * Whether the repository ignores a path it does not track, by git's rules:
 * each `.gitignore` applies to its own folder and below, the deepest one that
 * names the path decides, and nothing under an ignored folder comes back.
 * `files`: the text of each `.gitignore`, by its repository path.
 */
export function ignoredBy(files: ReadonlyMap<string, string>): (path: string) => boolean {
  const rules = new Map<string, Ignore>();
  for (const [path, text] of files) rules.set(path.slice(0, -'.gitignore'.length).replace(/\/$/, ''), ignore({ ignorecase: false }).add(text));
  const always = ignore({ ignorecase: false }).add(ALWAYS_IGNORED);
  const folders = new Map<string, boolean>();
  const verdict = (path: string, folder: boolean): boolean => {
    const name = folder ? `${path}/` : path;
    if (always.ignores(name)) return true;
    for (let at = path.lastIndexOf('/'); ; at = path.lastIndexOf('/', at - 1)) {
      const dir = at < 0 ? '' : path.slice(0, at);
      const said = rules.get(dir)?.test(dir ? name.slice(dir.length + 1) : name);
      if (said?.ignored) return true;
      if (said?.unignored) return false;
      if (at < 0) return false;
    }
  };
  const folderIgnored = (folder: string): boolean => {
    let known = folders.get(folder);
    if (known === undefined) {
      const up = folder.lastIndexOf('/');
      known = (up > 0 && folderIgnored(folder.slice(0, up))) || verdict(folder, true);
      folders.set(folder, known);
    }
    return known;
  };
  return (path) => {
    const up = path.lastIndexOf('/');
    return (up > 0 && folderIgnored(path.slice(0, up))) || verdict(path, false);
  };
}

// ─── Waiting until a folder is quiet ────────────────────────────────────────

/** A change in `/Project` goes out once nothing changed for this long… */
export const QUIET_MS = 60_000;
/** …and at the latest this long after the first change that waits. */
export const QUIET_MAX_MS = 10 * 60_000;

export interface QuietState {
  digest: string | null;
  since: Date | null;
  changedAt: Date | null;
}

/**
 * Whether the waiting folder changes (`digest`; null: none) go out now, and
 * what to remember until the next pass.
 */
export function quiet(before: QuietState, digest: string | null, now: Date, window = { quietMs: QUIET_MS, maxMs: QUIET_MAX_MS }): { ready: boolean; next: QuietState } {
  if (digest === null) return { ready: true, next: { digest: null, since: null, changedAt: null } };
  const since = before.since ?? now;
  const changedAt = before.digest === digest && before.changedAt ? before.changedAt : now;
  const ready = now.getTime() - changedAt.getTime() >= window.quietMs || now.getTime() - since.getTime() >= window.maxMs;
  return { ready, next: { digest, since, changedAt } };
}
