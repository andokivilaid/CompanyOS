/**
 * The session tree on disk (One Tree Plan P2; the contract and the pure plan
 * are in `workspace-tree.ts`): lay it out, bring it up to date, list what the
 * box changed. kortixd runs {@link syncSessionTree} at boot and when a turn
 * starts; `kortix config pull` runs the same code. Node only.
 *
 * Safety rules:
 * - A file the tree did not put there, or that changed since, is never
 *   written over or removed. Each write checks the file again just before it.
 * - A write is a temporary file in the tree's own folder and a rename, so no
 *   reader sees half a file.
 * - A path never leaves the tree. Each change holds its file's folder open and
 *   works through that handle ({@link inFolderOf}), so a folder swapped for a
 *   link meanwhile sends nothing elsewhere.
 * - The state file is written before the first write or removal (`pending`,
 *   `removing`) and after the last. One process at a time holds the lock.
 * - The state file is in the box, so the agent can write it: a path in it that
 *   is no tree file is dropped as it is read.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream, readFileSync, type Stats } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGunzip } from 'node:zlib';
import {
  LOCAL_OTHER,
  planSessionTree,
  sessionTreeEdits,
  SESSION_TREE_MAX_ARCHIVE_BYTES,
  SESSION_TREE_META_DIR,
  SESSION_TREE_STATE_PATH,
  treePathRefused,
  type LocalSide,
  type SessionTreeAnswer,
  type SessionTreeEdits,
  type SessionTreeEntry,
  type SessionTreeFile,
  type SessionTreeMode,
  type SessionTreeRequest,
  type SessionTreeState,
} from './workspace-tree';

const PARALLEL = 16;

async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

// ─── state ───────────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tree's state under `dir`, or null: no tree was laid out there (or its state does not read). */
export async function readSessionTreeState(dir: string): Promise<SessionTreeState | null> {
  try {
    return parseState(await readFile(join(dir, SESSION_TREE_STATE_PATH), 'utf8'));
  } catch {
    return null;
  }
}

/** {@link readSessionTreeState}, synchronous: a command decides by it before it runs. */
export function readSessionTreeStateSync(dir: string): SessionTreeState | null {
  try {
    return parseState(readFileSync(join(dir, SESSION_TREE_STATE_PATH), 'utf8'));
  } catch {
    return null;
  }
}

function parseState(text: string): SessionTreeState | null {
  const raw = JSON.parse(text) as Partial<SessionTreeState>;
  const strings = [raw.workspace_id, raw.session_id, raw.version, raw.view].every((value) => typeof value === 'string');
  if (raw.format !== 1 || !strings || !isRecord(raw.files) || !isRecord(raw.behind)) return null;
  return {
    ...(raw as SessionTreeState),
    files: treePaths(raw.files, isEntry),
    behind: treePaths(raw.behind, (sha): sha is string | null => sha === null || isSha(sha)),
    ...(raw.pending === undefined ? {} : { pending: treePaths(isRecord(raw.pending) ? raw.pending : {}, isSha) }),
    ...(raw.removing === undefined ? {} : { removing: (Array.isArray(raw.removing) ? raw.removing : []).filter((path) => typeof path === 'string' && !treePathRefused(path)) }),
  };
}

/** A content hash, and never a word the sync itself uses for a side ({@link LOCAL_OTHER}): a state naming that would match a path behind a link. */
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const isEntry = (value: unknown): value is SessionTreeEntry =>
  Array.isArray(value) && isSha(value[0]) && typeof value[1] === 'number' && typeof value[2] === 'number' && (value[3] === undefined || value[3] === '100644' || value[3] === '100755');

/** The tree files of `map` whose value is one: any other key would send a removal or a write out of the tree. */
function treePaths<T>(map: Record<string, unknown>, valid: (value: unknown) => value is T): Record<string, T> {
  return Object.fromEntries(Object.entries(map).filter((pair): pair is [string, T] => !treePathRefused(pair[0]) && valid(pair[1])));
}

export async function writeSessionTreeState(dir: string, state: SessionTreeState): Promise<void> {
  await replaceFile(dir, join(dir, SESSION_TREE_STATE_PATH), JSON.stringify(state));
}

let tempSeq = 0;
const tempPath = (dir: string) => join(dir, SESSION_TREE_META_DIR, `in-${process.pid}-${++tempSeq}`);

/**
 * Write `body` as `full` in one step: a temporary file in the tree's folder,
 * then a rename. Answers the file as written, read before the rename: after
 * it, another process may have written the file already.
 */
async function replaceFile(dir: string, full: string, body: string | Uint8Array, mode?: number): Promise<Stats> {
  const tmp = tempPath(dir);
  await mkdir(dirname(tmp), { recursive: true });
  try {
    await writeFile(tmp, body, { flag: 'wx' });
    if (mode !== undefined) await chmod(tmp, mode);
    const written = await lstat(tmp);
    await rename(tmp, full);
    return written;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// ─── the lock ────────────────────────────────────────────────────────────────

/** This boot of this computer: a lock from another one is stale, whatever its pid says. */
function bootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'no-boot-id';
  }
}

function lockIsStale(text: string): boolean {
  const [pid, boot] = text.split(' ');
  if (boot !== bootId()) return true;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** The lock file as one read saw it, or null: gone. Its time and inode tell it from a later lock with the same text. */
async function readLock(path: string): Promise<{ text: string; mtimeMs: number; ino: number } | null> {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { mtimeMs, ino } = await handle.stat();
    return { text: await handle.readFile('utf8'), mtimeMs, ino };
  } finally {
    await handle.close();
  }
}

/**
 * Take the stale lock `seen` away. Another waiting process may have done so
 * and made its own since: that one goes back. (Node has no OS file lock and
 * no "rename if it is still this file". A third process that makes a lock in
 * the moment between the two calls would run beside the one put aside.)
 */
async function dropStaleLock(dir: string, lock: string, seen: { text: string; mtimeMs: number; ino: number }): Promise<void> {
  const aside = tempPath(dir);
  if (!(await rename(lock, aside).then(() => true, () => false))) return;
  const moved = await readLock(aside);
  if (moved && (moved.ino !== seen.ino || moved.mtimeMs !== seen.mtimeMs || moved.text !== seen.text)) await link(aside, lock).catch(() => undefined);
  await rm(aside, { force: true });
}

/** The process that holds a lock now, by its folder. A pid alone would let two syncs of one process in at once. */
const heldHere = new Set<string>();

/**
 * `work` with the tree of `dir` locked against every other sync and push.
 * Waits up to `waitMs`, then answers null.
 */
export async function withSessionTreeLock<T>(dir: string, waitMs: number, work: () => Promise<T>): Promise<{ value: T } | null> {
  const lock = join(dir, SESSION_TREE_META_DIR, 'lock');
  await mkdir(dirname(lock), { recursive: true });
  const mine = `${process.pid} ${bootId()}`;
  const until = Date.now() + waitMs;
  for (;;) {
    if (!heldHere.has(lock)) {
      heldHere.add(lock);
      try {
        const handle = await open(lock, 'wx');
        await handle.writeFile(mine);
        await handle.close();
        break;
      } catch (error) {
        heldHere.delete(lock);
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const seen = await readLock(lock);
        // An empty lock is one another process just made: it is not stale until it is old.
        if (seen && (seen.text === '' ? Date.now() - seen.mtimeMs > 10_000 : seen.text === mine || lockIsStale(seen.text))) {
          await dropStaleLock(dir, lock, seen);
          continue;
        }
      }
    }
    if (Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    return { value: await work() };
  } finally {
    await rm(lock, { force: true }).catch(() => undefined);
    heldHere.delete(lock);
  }
}

// ─── reading the disk ────────────────────────────────────────────────────────

async function sha256Of(full: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(full)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const modeOf = (entry: Stats): SessionTreeMode => ((entry.mode & 0o111) !== 0 ? '100755' : '100644');

/** What is on disk under `dir`, by repository path. The mode in an entry it answers is the disk's, where a state entry's is the workspace's. A file as its state entry left it (size and time) is not read. */
class Disk {
  /** Folders known to be real folders in the tree. */
  private readonly folders = new Map<string, Promise<boolean>>();

  constructor(private readonly dir: string) {}

  full(path: string): string {
    return join(this.dir, ...path.split('/'));
  }

  /** Every folder on the way to `path` is a folder and no link, or is not there yet. */
  async reachable(path: string): Promise<boolean> {
    const at = path.lastIndexOf('/');
    if (at < 0) return true;
    const folder = path.slice(0, at);
    let known = this.folders.get(folder);
    if (!known) {
      known = this.reachable(folder).then(async (ok) => {
        if (!ok) return false;
        const entry = await lstat(this.full(folder)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
        return entry === null || entry.isDirectory();
      });
      this.folders.set(folder, known);
    }
    return known;
  }

  /** The file at `path`: its entry, null for nothing there, `other` for what is no plain file or lies behind a link. */
  async side(path: string, known?: SessionTreeEntry): Promise<SessionTreeEntry | null | typeof LOCAL_OTHER> {
    if (!(await this.reachable(path))) return LOCAL_OTHER;
    let entry: Stats;
    try {
      entry = await lstat(this.full(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
    if (!entry.isFile()) return LOCAL_OTHER;
    if (known && known[1] === entry.size && known[2] === entry.mtimeMs) return [known[0], known[1], known[2], modeOf(entry)];
    return [await sha256Of(this.full(path)), entry.size, entry.mtimeMs, modeOf(entry)];
  }

  /** The sides of `paths`. */
  async sides(paths: Iterable<string>, files: Record<string, SessionTreeEntry>): Promise<Map<string, SessionTreeEntry | null | typeof LOCAL_OTHER>> {
    const out = new Map<string, SessionTreeEntry | null | typeof LOCAL_OTHER>();
    await eachOf([...new Set(paths)], async (path) => void out.set(path, await this.side(path, Object.hasOwn(files, path) ? files[path] : undefined)));
    return out;
  }
}

/** `side` as the state records it: with the mode the workspace holds, when that is known. */
const recorded = ([sha, size, mtimeMs]: SessionTreeEntry, mode: SessionTreeMode | undefined): SessionTreeEntry => (mode === undefined ? [sha, size, mtimeMs] : [sha, size, mtimeMs, mode]);

const shaOf = (side: SessionTreeEntry | null | typeof LOCAL_OTHER | undefined): LocalSide => (side === undefined || side === null ? null : side === LOCAL_OTHER ? LOCAL_OTHER : side[0]);

// ─── the archive ─────────────────────────────────────────────────────────────

/**
 * The regular files of a `tar.gz` the API built: ustar headers, a pax `path`
 * record for a long or non-ASCII path. Any other entry is an error. One file
 * is in memory at a time.
 */
export async function* readTreeArchive(gz: AsyncIterable<Uint8Array>, maxFileBytes = 256 * 1024 * 1024): AsyncGenerator<{ path: string; bytes: Buffer }> {
  const gunzip = createGunzip();
  let failed: unknown;
  const pump = (async () => {
    let bytes = 0;
    for await (const chunk of gz) {
      bytes += chunk.byteLength;
      if (bytes > SESSION_TREE_MAX_ARCHIVE_BYTES) throw new Error(`the tree archive is over ${SESSION_TREE_MAX_ARCHIVE_BYTES} bytes`);
      if (!gunzip.write(chunk)) await new Promise<void>((resolve, reject) => {
        gunzip.once('drain', resolve);
        gunzip.once('close', () => reject(new Error('the tree archive reader stopped')));
      });
    }
    gunzip.end();
  })().catch((error) => {
    failed = error;
    gunzip.destroy(error as Error);
  });
  let have: Buffer[] = [];
  let held = 0;
  const source = gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  /** The next `size` bytes; null at the end of the archive. */
  const take = async (size: number): Promise<Buffer | null> => {
    while (held < size) {
      const next = await source.next();
      if (next.done) {
        if (held === 0) return null;
        throw new Error('the tree archive ends inside an entry');
      }
      have.push(next.value);
      held += next.value.length;
    }
    const all = have.length === 1 ? have[0]! : Buffer.concat(have);
    have = all.length > size ? [all.subarray(size)] : [];
    held = all.length - size;
    return all.subarray(0, size);
  };
  try {
    let named: string | null = null;
    for (;;) {
      const header = await take(512);
      if (!header || header.every((byte) => byte === 0)) break;
      const size = Number.parseInt(header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim() || '0', 8);
      if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) throw new Error('the tree archive holds an entry with no valid size');
      const type = String.fromCharCode(header[156]!);
      const body = size ? await take(size + ((512 - (size % 512)) % 512)) : Buffer.alloc(0);
      if (!body) throw new Error('the tree archive ends inside an entry');
      const bytes = body.subarray(0, size);
      if (type === 'x') {
        named = /^\d+ path=([\s\S]*)\n$/.exec(bytes.toString('utf8'))?.[1] ?? null;
        continue;
      }
      if (type !== '0') throw new Error(`the tree archive holds an entry of type ${JSON.stringify(type)}`);
      yield { path: named ?? header.toString('utf8', 0, 100).replace(/\0.*$/, ''), bytes };
      named = null;
    }
  } catch (error) {
    throw failed ?? error;
  } finally {
    gunzip.destroy();
    void pump;
  }
  if (failed) throw failed;
}

// ─── the sync ────────────────────────────────────────────────────────────────

/** How a sync asks the API: the box's own session credential on both calls. */
export interface SessionTreeSource {
  /** `POST …/config-tree`. Null: no tree for this session (the flag is off, an API without the route). */
  ask(request: SessionTreeRequest): Promise<SessionTreeAnswer | null>;
  /** The bytes at an answer's `archive`. */
  archive(url: string): Promise<AsyncIterable<Uint8Array>>;
}

export interface SessionTreeSync {
  version: string;
  written: string[];
  removed: string[];
  /** Files the box changed that also moved in the workspace. */
  behind: string[];
  /** Files on the server at names no box writes. */
  refused: string[];
}

export interface SessionTreeTarget {
  dir: string;
  workspaceId: string;
  sessionId: string;
}

/** The most answers one sync takes: an older whole tree, the changes since, and two more saves meanwhile. */
const MAX_ROUNDS = 4;

/**
 * Bring the tree under `target.dir` to the workspace's current version. Null:
 * no tree for this session, or another process holds the lock for longer than
 * `waitMs`. The caller holds no lock.
 */
export async function syncSessionTree(target: SessionTreeTarget, source: SessionTreeSource, waitMs = 0): Promise<SessionTreeSync | null> {
  return (await withSessionTreeLock(target.dir, waitMs, () => syncLocked(target, source)))?.value ?? null;
}

export async function syncLocked(target: SessionTreeTarget, source: SessionTreeSource): Promise<SessionTreeSync | null> {
  const done: SessionTreeSync = { version: '', written: [], removed: [], behind: [], refused: [] };
  let state = await readSessionTreeState(target.dir);
  if (state && state.workspace_id !== target.workspaceId) state = null;
  // A first layout never goes into a git clone: its files are the clone's.
  if (!state && (await lstat(join(target.dir, '.git')).then(() => true, () => false))) return null;
  // Files a dead sync was writing: the lock is this one's, so no other process uses them.
  const meta = join(target.dir, SESSION_TREE_META_DIR);
  for (const name of await readdir(meta).catch(() => [])) if (/^in-\d+-\d+$/.test(name)) await rm(join(meta, name), { force: true });
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const settled: { state: SessionTreeState | null; whole: boolean } = state ? await settle(target, state) : { state: null, whole: true };
    state = settled.state;
    const answer = await source.ask(!state ? {} : settled.whole ? { since: state.version } : { since: state.version, view: state.view });
    if (!answer) return round === 0 ? null : { ...done, behind: behindOf(state) };
    done.version = answer.version;
    if (answer.status === 'current') return { ...done, behind: behindOf(state) };
    if (answer.status === 'changes' && (!state || settled.whole)) throw new Error('the API answered changes to a request for the whole tree');
    state = await apply(target, state, answer, source, done);
    if (answer.complete) break;
  }
  return { ...done, behind: behindOf(state) };
}

const behindOf = (state: SessionTreeState | null) => Object.keys(state?.behind ?? {}).sort();

/**
 * The state as the last sync should have left it: files a dead sync wrote are
 * the tree's. `whole`: the changes since its version are not enough, because
 * a sync died, the state came from another session, or a file that was behind
 * is no longer edited.
 */
async function settle(target: SessionTreeTarget, state: SessionTreeState): Promise<{ state: SessionTreeState; whole: boolean }> {
  const next: SessionTreeState = { ...state, session_id: target.sessionId, files: { ...state.files }, behind: { ...state.behind } };
  const pending = state.pending ?? {};
  const removing = state.removing ?? [];
  delete next.pending;
  delete next.removing;
  const sides = await new Disk(target.dir).sides([...Object.keys(pending), ...removing, ...Object.keys(next.behind)], next.files);
  for (const [path, sha] of Object.entries(pending)) {
    const side = sides.get(path);
    if (Array.isArray(side) && side[0] === sha) next.files[path] = recorded(side, Object.hasOwn(next.files, path) ? next.files[path]![3] : undefined);
  }
  for (const path of removing) if (sides.get(path) === null) delete next.files[path];
  const free = Object.keys(next.behind).some((path) => shaOf(sides.get(path)) === (Object.hasOwn(next.files, path) ? next.files[path]![0] : null));
  return { state: next, whole: state.pending !== undefined || state.session_id !== target.sessionId || free };
}

async function apply(target: SessionTreeTarget, state: SessionTreeState | null, answer: Exclude<SessionTreeAnswer, { status: 'current' }>, source: SessionTreeSource, done: SessionTreeSync): Promise<SessionTreeState> {
  const { dir } = target;
  const disk = new Disk(dir);
  const held = state?.files ?? {};
  const files = answer.files.filter(([path]) => {
    if (!treePathRefused(path)) return true;
    done.refused.push(path);
    return false;
  });
  const removed = answer.status === 'changes' ? answer.removed.filter((path) => !treePathRefused(path)) : [];
  const sides = await disk.sides([...files.map(([path]) => path), ...removed, ...(answer.status === 'full' ? Object.keys(held) : [])], held);
  const plan = planSessionTree(state, answer.status === 'full' ? { status: 'full', files } : { status: 'changes', files, removed }, (path) => shaOf(sides.get(path)), (path) => {
    const side = sides.get(path);
    return Array.isArray(side) ? side[3] : undefined;
  });

  const next: SessionTreeState = {
    format: 1,
    workspace_id: target.workspaceId,
    session_id: target.sessionId,
    version: answer.version,
    view: answer.view,
    files: { ...held },
    behind: plan.behind,
  };
  for (const [path, mode] of plan.adopt) next.files[path] = recorded(sides.get(path) as SessionTreeEntry, mode);
  for (const [path, mode] of Object.entries(plan.edited)) next.files[path] = recorded(next.files[path]!, mode);
  for (const path of plan.forget) delete next.files[path];

  if (plan.write.length || plan.remove.length) {
    await writeSessionTreeState(dir, {
      ...next,
      version: state?.version ?? answer.version,
      // No view: until the last write lands, the tree is asked for whole.
      view: '',
      behind: state?.behind ?? {},
      pending: Object.fromEntries(plan.write.map(([path, , sha]) => [path, sha])),
      removing: plan.remove,
    });
  }
  /** The box's file at `path` is still as the plan saw it. */
  const still = async (path: string) => {
    const was = sides.get(path);
    const now = await new Disk(dir).side(path, Array.isArray(was) ? was : undefined);
    return shaOf(now) === shaOf(was) && (!Array.isArray(now) || !Array.isArray(was) || now[3] === was[3]);
  };
  const written = new Set(plan.write.map(([path]) => path));
  for (const [path, mode] of Object.entries(plan.chmod)) {
    // Gone since: the box's own deletion.
    if (!written.has(path)) await inFolderOf(dir, path, false, (at) => setMode(at, mode));
  }
  for (const path of plan.remove) {
    if (!(await still(path))) {
      next.behind[path] = null;
      continue;
    }
    await removeTreeFile(dir, path);
    delete next.files[path];
    done.removed.push(path);
    await dropEmptyFolders(dir, path);
  }
  if (plan.write.length) {
    const wanted = new Map(plan.write.map((file) => [file[0], file]));
    for await (const { path, bytes } of readTreeArchive(await source.archive(answer.archive))) {
      const file = wanted.get(path);
      if (!file) continue;
      wanted.delete(path);
      if (createHash('sha256').update(bytes).digest('hex') !== file[2]) throw new Error(`the tree archive holds other bytes for ${path} than the answer names`);
      const entry = (await still(path)) ? await writeTreeFile(dir, file, bytes, plan.chmod[path]) : null;
      if (entry) {
        next.files[path] = entry;
        done.written.push(path);
      } else {
        next.behind[path] = file[2];
      }
    }
    if (wanted.size) throw new Error(`the tree archive lacks ${wanted.size} file(s) the answer names, such as ${[...wanted.keys()][0]}`);
  }
  await writeSessionTreeState(dir, next);
  return next;
}

/** Set the mode of the plain file at `full`, never through a link. */
async function setMode(full: string, mode: SessionTreeMode): Promise<void> {
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => (['ENOENT', 'ELOOP', 'EACCES'].includes(error.code ?? '') ? null : Promise.reject(error)));
  if (!handle) return;
  try {
    if ((await handle.stat()).isFile()) await handle.chmod(mode === '100755' ? 0o755 : 0o644);
  } finally {
    await handle.close();
  }
}

const FOLDER_ONLY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
/** Codes that say a folder on the way is gone, a link or a file. */
const NO_FOLDER = ['ENOENT', 'ENOTDIR', 'ELOOP'];

/**
 * `work` with a name for `path` that stays in its folder: `/proc/self/fd/<n>/<file>`
 * of a handle opened one folder at a time, never through a link (Node has no
 * `openat`). Null: a folder on the way is not there, or is a link or a file.
 * `make`: make the folders that are missing. Only a sandbox needs the handle:
 * elsewhere (`kortix config` on a laptop) the folders are checked right before.
 */
export async function inFolderOf<T>(dir: string, path: string, make: boolean, work: (at: string) => Promise<T>): Promise<T | null> {
  const folders = path.split('/');
  const name = folders.pop()!;
  if (process.platform !== 'linux') {
    const disk = new Disk(dir);
    if (!(await disk.reachable(path))) return null;
    if (make) await mkdir(dirname(disk.full(path)), { recursive: true });
    return work(disk.full(path));
  }
  let folder = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const next of folders) {
      const at = `/proc/self/fd/${folder.fd}/${next}`;
      if (make) await mkdir(at).catch((error: NodeJS.ErrnoException) => (error.code === 'EEXIST' ? undefined : Promise.reject(error)));
      const opened = await open(at, FOLDER_ONLY).catch((error: NodeJS.ErrnoException) => (NO_FOLDER.includes(error.code ?? '') ? null : Promise.reject(error)));
      if (!opened) return null;
      const last = folder;
      folder = opened;
      await last.close();
    }
    return await work(`/proc/self/fd/${folder.fd}/${name}`);
  } finally {
    await folder.close();
  }
}

/** Write one file of the tree, with `diskMode` when the box gave it a mode of its own. Null: a folder or a link the box made stands in its way. */
export async function writeTreeFile(dir: string, [path, mode]: SessionTreeFile, bytes: Uint8Array, diskMode = mode): Promise<SessionTreeEntry | null> {
  let entry: Stats | null;
  try {
    entry = await inFolderOf(dir, path, true, (at) => replaceFile(dir, at, bytes, diskMode === '100755' ? 0o755 : 0o644));
  } catch (error) {
    if (['EISDIR', 'ENOTDIR', 'EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
  if (!entry) return null;
  return [createHash('sha256').update(bytes).digest('hex'), entry.size, entry.mtimeMs, mode];
}

/** Remove one file of the tree, never one behind a link. */
async function removeTreeFile(dir: string, path: string): Promise<void> {
  await inFolderOf(dir, path, false, (at) => unlink(at).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error))));
}

async function dropEmptyFolders(dir: string, path: string): Promise<void> {
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
    // Not empty, gone, or behind a link: the folders above stay too.
    if (!(await inFolderOf(dir, path.slice(0, at), false, (folder) => rmdir(folder).then(() => true, () => false)))) return;
  }
}

/**
 * Take the unedited files of another session's tree away. `/workspace` can
 * start as a copy of another session's (a fork, the workspace cache), whose
 * agent may read more than this one. Run before this session's agent starts.
 * Files the other session changed or made stay: the copy is of its work. The
 * next sync lays this session's own tree out around them. True: there was one.
 */
export async function dropForeignSessionTree(target: SessionTreeTarget): Promise<boolean> {
  const state = await readSessionTreeState(target.dir);
  if (!state || (state.session_id === target.sessionId && state.workspace_id === target.workspaceId)) return false;
  const files = { ...state.files };
  for (const [path, sha] of Object.entries(state.pending ?? {})) files[path] = [sha, -1, -1];
  const disk = new Disk(target.dir);
  const sides = await disk.sides(Object.keys(files), files);
  const gone = new Set(state.removing ?? []);
  const kept: Record<string, SessionTreeEntry> = {};
  const remove: string[] = [];
  for (const [path, entry] of Object.entries(files)) {
    const side = sides.get(path);
    if (shaOf(side) === entry[0]) remove.push(path);
    else if (Object.hasOwn(state.files, path) && !(side === null && gone.has(path))) kept[path] = entry;
  }
  // Written first: a boot that dies half way does not leave them as deletions of this session.
  if (remove.length) await writeSessionTreeState(target.dir, { ...state, removing: [...gone, ...remove] });
  await eachOf(remove, async (path) => {
    // A new look at the folders on the way: one may be a link by now.
    if (shaOf(await new Disk(target.dir).side(path, sides.get(path) as SessionTreeEntry)) === files[path]![0]) await removeTreeFile(target.dir, path);
    else if (Object.hasOwn(state.files, path)) kept[path] = files[path]!;
  });
  for (const path of Object.keys(files)) if (!Object.hasOwn(kept, path)) await dropEmptyFolders(target.dir, path);
  await writeSessionTreeState(target.dir, { ...state, workspace_id: target.workspaceId, session_id: target.sessionId, view: '', behind: {}, files: state.workspace_id === target.workspaceId ? kept : {}, pending: undefined, removing: undefined });
  return true;
}

// ─── what the box changed ────────────────────────────────────────────────────

/** Names no save ever takes, whatever `.gitignore` says; the last one that matches wins, as in git. */
const NEVER_SAVED = ['node_modules', '/memory', '/.kortix/*', '!/.kortix/opencode', '*.mine'];

/**
 * The files of the box that are no part of the state and that `.gitignore`
 * does not ignore, by git's own rules (`git ls-files --others` with an empty
 * repository of its own, never the box's git config). A nested git clone is
 * left out whole. Files the state holds are the tree's also when a
 * `.gitignore` names them, as a file git tracks is.
 */
async function untrackedFiles(dir: string): Promise<string[]> {
  const scratch = await mkdtemp(join(tmpdir(), 'kortix-tree-'));
  try {
    const gitDir = join(scratch, 'git');
    const env = { PATH: process.env.PATH ?? '', HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    await git(['init', '-q', '--bare', gitDir], env);
    const out = await git(['--git-dir', gitDir, '--work-tree', dir, '-c', 'core.excludesFile=/dev/null', '-c', 'core.bare=false', 'ls-files', '--others', '-z', ...NEVER_SAVED.flatMap((pattern) => ['-x', pattern]), '--exclude-standard'], env, dir);
    return out.split('\0').filter((path) => path && !path.endsWith('/'));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function git(args: string[], env: Record<string, string>, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Expo's types make NODE_ENV required in ProcessEnv; git needs none.
    const child = spawn('git', args, { env: env as NodeJS.ProcessEnv, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => (err = (err + chunk.toString()).slice(-2_000)));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`git ${args[0]} failed: ${err.trim()}`))));
  });
}

/** What the box changed since the tree's state. A new file is named, never read. What a sync that died wrote or removed is no edit of the box. */
export async function readSessionTreeEdits(dir: string, state: SessionTreeState): Promise<SessionTreeEdits> {
  const disk = new Disk(dir);
  const pending = state.pending ?? {};
  const removing = new Set(state.removing ?? []);
  const [untracked, sides] = await Promise.all([untrackedFiles(dir), disk.sides([...Object.keys(state.files), ...Object.keys(pending)], state.files)]);
  const files = { ...state.files };
  for (const [path, side] of sides) {
    if (Array.isArray(side) && Object.hasOwn(pending, path) && side[0] === pending[path]) files[path] = side;
    else if (side === null && removing.has(path)) delete files[path];
  }
  const local = new Map<string, string>();
  const modes = new Map<string, SessionTreeMode>();
  // A folder or a link where the tree had a file is a file that is gone.
  for (const [path, side] of sides) {
    // Not in the state: a file of the box where a dead sync was to write. `untracked` names it, unless it is ignored.
    if (!Array.isArray(side) || !Object.hasOwn(files, path)) continue;
    local.set(path, side[0]);
    modes.set(path, side[3]!);
  }
  await eachOf(
    untracked.filter((path) => !local.has(path) && !Object.hasOwn(files, path) && !treePathRefused(path)),
    async (path) => {
      if (await lstat(disk.full(path)).then((entry) => entry.isFile(), () => false)) local.set(path, '');
    },
  );
  return sessionTreeEdits({ files }, local, modes);
}
