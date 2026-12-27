/**
 * The local copy of a workspace's config for `kortix config` (Config Volume
 * Plan P4.7), on a workspace served from its config volume: a folder of the
 * config files and `.kortix/config-state.json`, the version they were pulled at and
 * the sha256 each file had then. A push sends only the files whose hash
 * changed since, and removes the files that are gone.
 *
 * Never part of the scan: the CLI's own files (this state and an older CLI's
 * `.kortix/link.json`), a `.git` folder at any depth (a repository's
 * internals), and `*.mine` files (a local edit kept aside after a conflict).
 * Every other file under `.kortix/` is config, such as `.kortix/opencode/`.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const STATE_DIR = '.kortix';
export const STATE_FILE = 'config-state.json';
export const MINE_SUFFIX = '.mine';

/** What `.kortix/config-state.json` holds. */
export interface ConfigState {
  workspace_id: string;
  /** The version the files were pulled or pushed at: the `base` of the next push. */
  version: string;
  /** The sha256 (hex) of each file at `version`, by repository path. */
  files: Record<string, string>;
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const statePath = (dir: string) => join(dir, STATE_DIR, STATE_FILE);

export function readState(dir: string): ConfigState | null {
  const path = statePath(dir);
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConfigState>;
  if (typeof raw.workspace_id !== 'string' || typeof raw.version !== 'string' || typeof raw.files !== 'object' || raw.files === null) {
    throw new Error(`${path} is not a kortix config state file. Pull into an empty folder.`);
  }
  return raw as ConfigState;
}

export function writeState(dir: string, state: ConfigState): void {
  mkdirSync(join(dir, STATE_DIR), { recursive: true });
  const sorted = Object.fromEntries(Object.entries(state.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  writeFileSync(statePath(dir), `${JSON.stringify({ ...state, files: sorted }, null, 2)}\n`);
}

/** The CLI's own files in a local copy, never config. */
const CLI_FILES = new Set([`${STATE_DIR}/${STATE_FILE}`, `${STATE_DIR}/link.json`]);
/**
 * One of the CLI's own names, in any letter case: on a case-insensitive disk
 * (macOS, Windows) `.KORTIX/link.json` is `.kortix/link.json`.
 */
const isCliFile = (path: string) => CLI_FILES.has(fold(path));
const isMineName = (path: string) => fold(path).endsWith(MINE_SUFFIX);
/**
 * Under `.kortix/` only `.kortix/opencode/` is config; everything else there
 * (this state, an older CLI's link, settings) is the CLI's or no one's. The
 * first two names are compared folded, as a case-insensitive or HFS+ disk
 * compares them.
 */
const outsideConfig = (path: string) => {
  const [first, second] = path.split('/').map(fold);
  return first === STATE_DIR && second !== 'opencode';
};

/** Every file of the local copy: repository path → sha256. */
export function scanLocal(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      const rel = relative(dir, full).split(sep).join('/');
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === '.git') continue;
        walk(full);
      } else if (entry.isFile() && !isMineName(rel) && !isCliFile(rel) && !outsideConfig(rel)) {
        found.set(rel, sha256(readFileSync(full)));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

/** What changed locally since `state`: written (new or edited) and removed paths, each sorted. */
export function localChanges(state: ConfigState, local: Map<string, string>): { written: string[]; removed: string[] } {
  const written = [...local].filter(([path, hash]) => state.files[path] !== hash).map(([path]) => path).sort();
  const removed = Object.keys(state.files).filter((path) => !local.has(path)).sort();
  return { written, removed };
}

/** Code points HFS+ ignores in a name: git strips them before it compares a name with `.git` (`is_hfs_dotgit`). */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
/** A name as a case-insensitive HFS+ or NTFS disk compares it. */
const fold = (name: string) => name.replace(HFS_IGNORED, '').toLowerCase();
/** `.git` or its NTFS short name `git~1` (any case), then only dots and spaces up to the end or a `:` stream name (`is_ntfs_dotgit`). */
const NTFS_DOTGIT = /^(?:\.git|git~1)[. ]*(?::|$)/i;
/** A Windows device name, alone or with an extension: `con`, `nul.md`, `com1`. */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i;
/**
 * A name Windows reads as another file or as no file: a trailing dot or
 * space (`link.json.` is `link.json`), a `:` (a drive or a data stream), a
 * device name, or a control character.
 */
const windowsAlias = (segment: string) =>
  /[. ]$/.test(segment) || segment.includes(':') || WINDOWS_DEVICE.test(segment) || /[\u0000-\u001f\u007f]/.test(segment);

/**
 * Why the CLI does not touch repository path `path` under `dir`, or null
 * when it may. A path from the server is data, never a place to write:
 * - `path`: not a plain relative path (empty, `.` or `..` segment, a leading
 *   `/`, `\`, NUL), a segment that names `.git` on NTFS or HFS+ (git's own
 *   rule, as the git export applies it), a name Windows reads as another
 *   file (a trailing dot or space, `:`, a device name, a control character),
 *   the CLI's own files, or a `.mine` name (the CLI's conflict copies), both
 *   in any letter case;
 * - `symlink`: a symbolic link on the way, which would take the write out of
 *   the folder. A missing folder is fine: the write makes a plain one.
 */
export function unsafeLocalPath(dir: string, path: string): 'path' | 'symlink' | null {
  if (!path || path.includes('\0') || path.includes('\\') || path.startsWith('/')) return 'path';
  const segments = path.split('/');
  const namesGit = (segment: string) => /^\.git$/i.test(segment.replace(HFS_IGNORED, '')) || NTFS_DOTGIT.test(segment);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || namesGit(segment) || windowsAlias(segment))) return 'path';
  if (isCliFile(path) || isMineName(path) || outsideConfig(path)) return 'path';
  // An NTFS 8.3 short name (`KORTI~1`) can stand for any longer name, `.kortix` included.
  if (segments.some((segment) => /~[0-9]/.test(segment))) return 'path';
  for (let depth = 1; depth <= segments.length; depth++) {
    let entry: ReturnType<typeof lstatSync>;
    try {
      entry = lstatSync(join(dir, ...segments.slice(0, depth)));
    } catch {
      return null;
    }
    if (entry.isSymbolicLink()) return 'symlink';
  }
  return null;
}

/** The file for `path` under `dir`; throws for a path {@link unsafeLocalPath} refuses. */
function localFile(dir: string, path: string): string {
  const unsafe = unsafeLocalPath(dir, path);
  if (unsafe) throw new Error(`${path}: ${unsafe === 'symlink' ? 'a symbolic link on the way leads out of the folder' : 'not a path the CLI writes'}.`);
  return join(dir, ...path.split('/'));
}

/** Write `bytes` at repository path `path` under `dir`, making its folders. */
export function writeLocal(dir: string, path: string, bytes: Uint8Array): void {
  const full = localFile(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  // The write itself reports a folder (EISDIR): a check before it could race.
  try {
    writeFileSync(full, bytes);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EISDIR') throw new Error(`${path} is a folder here; the config holds a file there.`);
    throw err;
  }
}

export function readLocal(dir: string, path: string): Uint8Array {
  return readFileSync(join(dir, ...path.split('/')));
}

export function removeLocal(dir: string, path: string): void {
  rmSync(localFile(dir, path), { force: true });
}

/** Keep the local file at `path` aside as `path.mine`; nothing when there is none. */
export function keepMine(dir: string, path: string): boolean {
  const full = localFile(dir, path);
  let bytes: Buffer;
  try {
    bytes = readFileSync(full);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EISDIR') return false;
    throw err;
  }
  const mine = `${full}${MINE_SUFFIX}`;
  // A link at the copy's name, a dangling one included, would take the copy
  // out of the folder. O_NOFOLLOW refuses it (ELOOP) in the same call that
  // opens the file, so no check runs before the write.
  let fd: number;
  try {
    fd = openSync(mine, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o666);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new Error(`${path}${MINE_SUFFIX}: a symbolic link; the CLI does not write through it.`);
    throw err;
  }
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  return true;
}
