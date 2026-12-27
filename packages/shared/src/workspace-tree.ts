/**
 * The session tree (One Tree Plan P2, flag `config_one_tree`): one writable
 * copy of the workspace repository in a session's `/workspace`, holding
 * exactly the files the session's agent may read. This file is the contract
 * the API, kortixd and the `kortix` CLI share, and the pure plan of a sync.
 * The file system half is `workspace-tree-fs.ts`. No imports: kortixd bundles
 * it.
 *
 * The API answers three things to a box that says which version it holds
 * (`POST …/sessions/:id/config-tree`, {@link SessionTreeAnswer}): nothing
 * changed, the changes since, or the whole tree. The bytes come from
 * `…/config-tree/archive` as one `tar.gz`.
 *
 * The rule of a sync: a file the box did not change follows the workspace; a
 * file it changed, made or deleted is never touched. Such a file that also
 * moved in the workspace is recorded as `behind`, and `kortix config push`
 * reports it as a conflict instead of writing over the other change.
 */

/** Where a session's tree lies. */
export const SESSION_TREE_DIR = '/workspace';
/** The tree's own folder inside it: the state, the lock and files on their way in. Never saved. */
export const SESSION_TREE_META_DIR = '.kortix/tree';
export const SESSION_TREE_STATE_PATH = `${SESSION_TREE_META_DIR}/state.json`;
/** Agent memory: a mount of the `/Memory` folder of Files, never a file of the tree. */
export const SESSION_TREE_MEMORY_DIR = 'memory';

/** The most files and bytes one tree holds (the largest known repository: about 8,000 files, 75 MB). Past either the API answers 413 `config_tree_too_large`, never a part of the tree. */
export const SESSION_TREE_MAX_FILES = 20_000;
export const SESSION_TREE_MAX_BYTES = 150 * 1024 * 1024;
/** The most bytes of a tree's archive. */
export const SESSION_TREE_MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
/** The most files and bytes one `changes` answer carries. Past either the API answers the whole tree. */
export const SESSION_TREE_MAX_CHANGED_FILES = 2_000;
export const SESSION_TREE_MAX_CHANGED_BYTES = 25 * 1024 * 1024;

/** The most files and bytes one `kortix config push` saves: the bounds of `POST /config/changes` (`CONFIG_CHANGE_MAX_PATHS`, `CONFIG_CHANGE_MAX_BYTES` of `@kortix/api-contract`). */
export const SESSION_TREE_SAVE_MAX_FILES = 500;
export const SESSION_TREE_SAVE_MAX_BYTES = 25 * 1024 * 1024;

export const SESSION_TREE_TOO_LARGE_CODE = 'config_tree_too_large';
/** 503 with `Retry-After`: the API builds the tree; ask again. */
export const SESSION_TREE_BUILDING_CODE = 'config_tree_building';
/** 409: the archive asked for is not the caller's view of now; ask for the tree again. */
export const SESSION_TREE_MOVED_CODE = 'config_tree_moved';

/** One file: repository path, git mode, sha256 of its bytes (hex), size. */
export type SessionTreeFile = [path: string, mode: '100644' | '100755', sha256: string, size: number];

export interface SessionTreeRequest {
  /** The version the box holds. */
  since?: string;
  /** The view it was read through (`view` of the answer that brought it). Left out: answer the whole tree, of no version before `since`. */
  view?: string;
}

export type SessionTreeAnswer =
  | { status: 'current'; version: string; view: string }
  | {
      /** `files` and `removed` are the changes since `since`. */
      status: 'changes';
      since: string;
      version: string;
      view: string;
      /** False: a newer version exists. Ask again with this one. */
      complete: boolean;
      files: SessionTreeFile[];
      removed: string[];
      archive: string;
    }
  | {
      /** `files` is every file of the tree. */
      status: 'full';
      version: string;
      view: string;
      complete: boolean;
      files: SessionTreeFile[];
      archive: string;
    };

const HEX64 = /^[0-9a-f]{64}$/;
const VERSION = /^vc_[0-9A-Z]{26}$/i;

function isTreeFile(value: unknown): value is SessionTreeFile {
  return (
    Array.isArray(value) &&
    typeof value[0] === 'string' &&
    (value[1] === '100644' || value[1] === '100755') &&
    typeof value[2] === 'string' &&
    HEX64.test(value[2]) &&
    Number.isSafeInteger(value[3]) &&
    value[3] >= 0
  );
}

/** `value` as an answer of the tree route; throws for anything else. Paths are checked where they are written ({@link treePathRefused}). */
export function parseSessionTreeAnswer(value: unknown): SessionTreeAnswer {
  const a = value as Record<string, unknown> | null;
  const bad = (what: string) => new Error(`the tree answer has no valid ${what}`);
  if (!a || typeof a !== 'object') throw bad('body');
  if (typeof a.version !== 'string' || !VERSION.test(a.version)) throw bad('version');
  if (typeof a.view !== 'string' || !HEX64.test(a.view)) throw bad('view');
  if (a.status === 'current') return value as SessionTreeAnswer;
  if (a.status !== 'changes' && a.status !== 'full') throw bad('status');
  if (!Array.isArray(a.files) || a.files.length > SESSION_TREE_MAX_FILES || !a.files.every(isTreeFile)) throw bad('files');
  if (typeof a.archive !== 'string' || !a.archive.startsWith('/v1/')) throw bad('archive');
  if (a.status === 'changes') {
    if (typeof a.since !== 'string') throw bad('since');
    if (!Array.isArray(a.removed) || !a.removed.every((p) => typeof p === 'string')) throw bad('removed');
  }
  return value as SessionTreeAnswer;
}

/**
 * Why the box writes, saves and removes no file at `path`, or null. A path
 * from the server is data: an absolute path, a `..`, a `.git` or a control
 * character never reaches the disk. The tree's own files, the CLI's state
 * (`.kortix/` but for `.kortix/opencode/`), `memory`, `node_modules` and the
 * CLI's `.mine` copies are no tree files.
 */
export function treePathRefused(path: string): 'unsafe' | 'not_tree' | null {
  if (!path || path.length > 4096 || path.startsWith('/') || /[\u0000-\u001f\u007f\\]/.test(path)) return 'unsafe';
  // `__proto__` is no key a plain object holds.
  if (path === '__proto__') return 'unsafe';
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')) return 'unsafe';
  if (parts[0] === SESSION_TREE_MEMORY_DIR) return 'not_tree';
  if (parts[0] === '.kortix' && parts[1] !== 'opencode') return 'not_tree';
  if (parts.includes('node_modules') || path.toLowerCase().endsWith('.mine')) return 'not_tree';
  return null;
}

export type SessionTreeMode = SessionTreeFile[1];

/**
 * A file as the sync left it: its sha256, size and modification time (ms), so
 * one with the same size and time is not hashed again, and its mode in the
 * workspace. An older build wrote no mode: the box's then counts as unedited.
 */
export type SessionTreeEntry = [sha256: string, size: number, mtimeMs: number, mode?: SessionTreeMode];

/** What the box holds: `<tree>/.kortix/tree/state.json`. */
export interface SessionTreeState {
  format: 1;
  workspace_id: string;
  /** The session the tree was laid out for. A forked `/workspace` carries another session's: its files are kept, and cut to this session's view. */
  session_id: string;
  version: string;
  view: string;
  /** Every file the tree put here, as the workspace held it when the box last took it. */
  files: Record<string, SessionTreeEntry>;
  /** Files the box changed that also moved in the workspace: the sha256 there now, or null for a file that is gone (or no longer readable). */
  behind: Record<string, string | null>;
  /**
   * The sha256 of files being written, set before the first write. A sync that
   * died half way leaves it: the next one takes the files that hold these
   * bytes as written by the tree, not as edits, and asks for the whole tree.
   */
  pending?: Record<string, string>;
  /** Files being removed, set with `pending`: one that is gone after a sync that died was removed by the tree, not by the box. */
  removing?: string[];
}

/** A path on disk: the sha256 of a plain file, null for nothing there, `other` for a folder, a link or a special file. */
export type LocalSide = string | null;
export const LOCAL_OTHER = 'other';

export interface SessionTreePlan {
  /** Files to write, from the archive. */
  write: SessionTreeFile[];
  /** The mode a file on disk takes, by path. A file of `write` named here keeps the mode the box gave it. */
  chmod: Record<string, SessionTreeMode>;
  /** Files on disk already as the workspace holds them, to record. */
  adopt: SessionTreeFile[];
  /** Unedited files that left the tree. */
  remove: string[];
  /** Files whose bytes the box changed and the workspace did not: the mode the workspace holds, to record. */
  edited: Record<string, SessionTreeMode>;
  /** Paths to drop from the state: gone here and there. */
  forget: string[];
  /** `behind` after the sync. */
  behind: Record<string, string | null>;
}

/**
 * What one answer does to the box. `local` says what is on disk at a path.
 * Pure: it is asked only about paths the answer or `behind` names, and, for a
 * whole tree, about every path of the state. `localMode` says the mode of a
 * plain file there.
 *
 * Bytes and mode are decided apart: a mode the box did not change follows the
 * workspace, and one it did change stays as its edit, also when new bytes
 * come in. A mode alone keeps no file the workspace removed.
 */
export function planSessionTree(
  state: Pick<SessionTreeState, 'files' | 'behind'> | null,
  answer: { status: 'changes'; files: readonly SessionTreeFile[]; removed: readonly string[] } | { status: 'full'; files: readonly SessionTreeFile[] },
  local: (path: string) => LocalSide,
  localMode: (path: string) => SessionTreeMode | undefined = () => undefined,
): SessionTreePlan {
  const files = state?.files ?? {};
  const base = (path: string): string | undefined => (Object.hasOwn(files, path) ? files[path]![0] : undefined);
  const behind: Record<string, string | null> = answer.status === 'full' ? {} : { ...(state?.behind ?? {}) };
  const plan: SessionTreePlan = { write: [], chmod: {}, adopt: [], edited: {}, remove: [], forget: [], behind };
  /** The box did not change `path`: it is as the tree left it. */
  const unedited = (path: string, now: LocalSide) => now !== null && now === base(path);
  /** The box gave `path` a mode of its own: not the one the tree left, or the file is not the tree's. */
  const modeEdited = (path: string) => {
    const now = localMode(path);
    if (now === undefined) return false;
    return !Object.hasOwn(files, path) || (files[path]![3] !== undefined && files[path]![3] !== now);
  };

  for (const file of answer.files) {
    const [path, mode, sha] = file;
    const now = local(path);
    delete behind[path];
    const follows = now !== null && localMode(path) !== undefined && localMode(path) !== mode && !modeEdited(path);
    if (now === sha) {
      plan.adopt.push(file);
      if (follows) plan.chmod[path] = mode;
    }
    // Nothing there: a new file, or one the box deleted. A deletion stays the box's edit.
    else if (now === null && base(path) === undefined) plan.write.push(file);
    else if (now !== null && unedited(path, now)) {
      plan.write.push(file);
      if (modeEdited(path)) plan.chmod[path] = localMode(path)!;
    }
    // The box's edit alone: the workspace still holds what the box started from.
    else if (base(path) === sha) {
      plan.edited[path] = mode;
      if (follows) plan.chmod[path] = mode;
    }
    else behind[path] = sha;
  }

  const left = answer.status === 'changes' ? answer.removed : Object.keys(files).filter(notIn(answer.files));
  for (const path of left) {
    const now = local(path);
    delete behind[path];
    if (base(path) === undefined) continue;
    if (now === null) plan.forget.push(path);
    else if (unedited(path, now)) plan.remove.push(path);
    else behind[path] = null;
  }
  return plan;
}

function notIn(files: readonly SessionTreeFile[]): (path: string) => boolean {
  const named = new Set(files.map(([path]) => path));
  return (path) => !named.has(path);
}

/** What the box changed since the tree's state, as `kortix config push` sends it. */
export interface SessionTreeEdits {
  added: string[];
  changed: string[];
  removed: string[];
}

/** The edits of the box, from what is on disk (`local`: path → sha256, and `modes`, tree files only). */
export function sessionTreeEdits(state: Pick<SessionTreeState, 'files'>, local: ReadonlyMap<string, string>, modes: ReadonlyMap<string, SessionTreeMode> = new Map()): SessionTreeEdits {
  const out: SessionTreeEdits = { added: [], changed: [], removed: [] };
  for (const [path, sha] of local) {
    if (!Object.hasOwn(state.files, path)) {
      out.added.push(path);
      continue;
    }
    const [was, , , mode] = state.files[path]!;
    if (was !== sha || (mode !== undefined && modes.has(path) && modes.get(path) !== mode)) out.changed.push(path);
  }
  for (const path of Object.keys(state.files)) if (!local.has(path)) out.removed.push(path);
  out.added.sort();
  out.changed.sort();
  out.removed.sort();
  return out;
}
