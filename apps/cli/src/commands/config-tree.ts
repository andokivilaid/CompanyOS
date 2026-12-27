/**
 * `kortix config push | status | diff | pull` with no folder, in a session
 * whose `/workspace` holds the workspace's files as one tree (One Tree Plan
 * P2, flag `config_one_tree`). kortixd lays the tree out and keeps it current
 * at the start of a turn; `@kortix/shared/workspace-tree-fs` is the code both
 * run. Here is the explicit save.
 *
 * - `push` first brings the tree to the workspace's current version, so a file
 *   that also moved there is found before anything is sent, then saves every
 *   edit as ONE version. It never splits a change by itself: a config whose
 *   agent file saved and whose skill did not is a broken config that runs.
 *   Past the bounds of one change it names the folders, and `--only` splits.
 * - A file changed on both sides stays as `<path>.mine` beside the
 *   workspace's; nothing is saved; exit 1. A held change prints its change
 *   request; exit 3; the edits stay unsaved here until a person decides.
 */
import { lstat, mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { constants, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { SESSION_TREE_DIR, SESSION_TREE_SAVE_MAX_BYTES, SESSION_TREE_SAVE_MAX_FILES, type SessionTreeEdits, type SessionTreeEntry, type SessionTreeMode, type SessionTreeState } from '@kortix/shared/workspace-tree';
import { SessionTreeApiError, sessionTreeSource } from '@kortix/shared/workspace-tree-client';
import {
  readSessionTreeEdits,
  readSessionTreeState,
  readSessionTreeStateSync,
  syncLocked,
  withSessionTreeLock,
  writeSessionTreeState,
  type SessionTreeSource,
  type SessionTreeSync,
} from '@kortix/shared/workspace-tree-fs';
import { ApiError, type ApiClient } from '../api/client.ts';
import type { Auth } from '../api/auth.ts';
import { emitJson } from '../command-helpers.ts';
import { keepMine, MINE_SUFFIX, readState, sha256 } from '../config-sync.ts';
import { boxFeatureFlags } from '../feature-flags.ts';
import { runGit } from '../git-run.ts';
import { C, status } from '../style.ts';
import { terminalName, terminalText as shown } from '../terminal-text.ts';

export interface TreeCtx {
  client: ApiClient;
  projectId: string;
  auth: Auth;
  /** The bytes of `path` at a version. */
  read(path: string, version: string): Promise<Uint8Array>;
  /** Prints an API refusal; its exit code. */
  surface(err: unknown): number;
}

/** How long a command waits for a sync of kortixd, and for the API to build the tree. */
const LOCK_WAIT_MS = 60_000;
const BUILD_WAIT_MS = 120_000;
/** The most files `diff` prints. */
const DIFF_MAX_FILES = 100;

const say = (line: string) => process.stdout.write(`${line}\n`);
const warn = (line: string) => process.stderr.write(`${line}\n`);
const refuse = (line: string): number => (warn(status.err(shown(line))), 1);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * The session tree a command means. `folder`: the one the caller named, which
 * must be the tree's own root. Without it, the nearest folder up from here
 * that holds a tree, unless a folder `kortix config pull <dir>` wrote or a git
 * clone is nearer; else, in a session whose tree is still on its way, the
 * session's workspace folder. Null: no tree, the command works as before.
 */
export function sessionTreeRoot(folder?: string): string | null {
  if (folder !== undefined) {
    const at = real(folder);
    return readSessionTreeStateSync(at) && !pulledAt(at) ? at : null;
  }
  const from = real('.');
  const nearest = nearestTree(from);
  if (nearest !== undefined) return nearest;
  const workspace = real(process.env.KORTIX_WORKSPACE || SESSION_TREE_DIR);
  if (!process.env.KORTIX_SESSION_ID || !boxFeatureFlags()?.has('config_one_tree') || !inside(workspace, from)) return null;
  for (let at = from; ; at = dirname(at)) {
    if (isRepository(at)) return null;
    if (at === workspace) return workspace;
  }
}

/** The folder at or above `from` that holds a session's files. Null: a folder `kortix config pull <dir>` wrote is nearer. Undefined: none up to the nearest git clone. */
export function nearestTree(from: string): string | null | undefined {
  for (let at = from; ; at = dirname(at)) {
    if (pulledAt(at)) return null;
    if (readSessionTreeStateSync(at)) return at;
    if (isRepository(at) || dirname(at) === at) return undefined;
  }
}

/** `dir` is a folder `kortix config pull <dir>` wrote. */
export function pulledAt(dir: string): boolean {
  try {
    return readState(dir) !== null;
  } catch {
    return true;
  }
}

const isRepository = (dir: string) => existsSync(join(dir, '.git'));

/** `only` (as typed, from here) as repository paths; throws for one outside the tree. */
function scopeOf(root: string, only: readonly string[]): (path: string) => boolean {
  if (!only.length) return () => true;
  const wanted = only.map((typed) => {
    const path = relative(root, resolve(real('.'), typed)).split(sep).join('/');
    if (path === '..' || path.startsWith('../')) throw new Error(`${typed} is not in ${root}.`);
    return path;
  });
  return (path) => wanted.some((at) => at === '' || path === at || path.startsWith(`${at}/`));
}

function within(edits: SessionTreeEdits, scope: (path: string) => boolean): SessionTreeEdits {
  return { added: edits.added.filter(scope), changed: edits.changed.filter(scope), removed: edits.removed.filter(scope) };
}

const countOf = ({ added, changed, removed }: SessionTreeEdits) => added.length + changed.length + removed.length;

// ─── the sync ────────────────────────────────────────────────────────────────

function sourceOf(ctx: TreeCtx, sessionId: string): SessionTreeSource {
  const source = sessionTreeSource({ apiUrl: ctx.auth.api_base, workspaceId: ctx.projectId, sessionId, token: ctx.auth.token });
  const until = Date.now() + BUILD_WAIT_MS;
  /** Again while the API builds the tree, or asks for a pause. */
  const patient = async <T>(work: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await work();
      } catch (error) {
        const wait = error instanceof SessionTreeApiError && (error.status === 503 || error.status === 429) ? (error.retryAfterMs ?? 3_000) : null;
        if (wait === null || Date.now() + wait > until) throw error;
        await sleep(wait);
      }
    }
  };
  return { ask: (request) => patient(() => source.ask(request)), archive: (url) => patient(() => source.archive(url)) };
}

/** `work` with the tree of `root` locked, for this session and workspace; an exit code. */
async function locked(ctx: TreeCtx, root: string, failed: string, work: (sync: () => Promise<SessionTreeSync | null>) => Promise<number>): Promise<number> {
  const sessionId = process.env.KORTIX_SESSION_ID?.trim();
  if (!sessionId) return refuse(`${root} holds a session's files: run this in that session.`);
  const state = readSessionTreeStateSync(root);
  if (state && state.workspace_id !== ctx.projectId) return refuse(`${root} holds the files of workspace ${state.workspace_id}, not of ${ctx.projectId}.`);
  const target = { dir: root, workspaceId: ctx.projectId, sessionId };
  const source = sourceOf(ctx, sessionId);
  try {
    const ran = await withSessionTreeLock(root, LOCK_WAIT_MS, () => work(() => syncLocked(target, source)));
    return ran ? ran.value : refuse('Another command is saving or updating these files. Try again.');
  } catch (error) {
    if (error instanceof SessionTreeApiError) return refuse(`${error.message}${error.code ? ` (${error.code})` : ''}. ${failed}`);
    throw error;
  }
}

const NO_TREE = 'Kortix lays out no workspace files for this session. Pull the config into a new folder: kortix config pull <dir>.';

// ─── commands ────────────────────────────────────────────────────────────────

export async function treePull(ctx: TreeCtx, root: string): Promise<number> {
  return locked(ctx, root, 'Your files are as they were.', async (sync) => {
    const done = await sync();
    if (!done) return refuse(NO_TREE);
    const state = (await readSessionTreeState(root))!;
    const edits = countOf(await readSessionTreeEdits(root, state));
    say(`${status.ok(`At version ${shown(state.version)}`)}: ${done.written.length} written, ${done.removed.length} removed, ${edits} of your edits kept.`);
    if (done.behind.length) {
      say(`  ${status.warn('Changed here and in the workspace; yours are in place, and push will ask you to merge:')} ${done.behind.map(shown).join(', ')}`);
    }
    if (done.refused.length) warn(`  ${status.warn('Not written here (a path the CLI does not write):')} ${done.refused.map(shown).join(', ')}`);
    return 0;
  });
}

export async function treeStatus(root: string): Promise<number> {
  const state = await readSessionTreeState(root);
  if (!state) return refuse(`The workspace's files are not in ${root} yet: run kortix config pull.`);
  const edits = await readSessionTreeEdits(root, state);
  say(`At version ${shown(state.version)}.`);
  if (!countOf(edits)) {
    say('No local changes.');
    return 0;
  }
  const row = (word: string) => (path: string) => say(`  ${word} ${terminalName(path)}${Object.hasOwn(state.behind, path) ? '  (also changed in the workspace)' : ''}`);
  edits.added.forEach(row('added   '));
  edits.changed.forEach(row('changed '));
  edits.removed.forEach(row('removed '));
  return 0;
}

/** The edits as a patch against the version here, by git itself on two throwaway folders. */
export async function treeDiff(ctx: TreeCtx, root: string, only: readonly string[]): Promise<number> {
  const state = await readSessionTreeState(root);
  if (!state) return refuse(`The workspace's files are not in ${root} yet: run kortix config pull.`);
  const edits = within(await readSessionTreeEdits(root, state), scopeOf(root, only));
  const all = [...edits.changed, ...edits.removed, ...edits.added].sort();
  if (!all.length) {
    say('No local changes.');
    return 0;
  }
  const picked = all.slice(0, DIFF_MAX_FILES);
  const isNew = new Set(edits.added);
  const gone = new Set(edits.removed);
  const scratch = await mkdtemp(join(tmpdir(), 'kortix-diff-'));
  try {
    for (const side of ['a', 'b']) await mkdir(join(scratch, side));
    const put = async (side: string, path: string, bytes: Uint8Array, mode: SessionTreeMode) => {
      const full = join(scratch, side, ...path.split('/'));
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, bytes, { mode: mode === '100755' ? 0o755 : 0o644 });
    };
    await Promise.all(
      picked.map(async (path) => {
        const full = join(root, ...path.split('/'));
        const here = gone.has(path) ? null : modeOf(await lstat(full));
        if (!isNew.has(path)) {
          const base = await ctx.read(path, state.version).catch((error: { status?: unknown }) => (error?.status === 404 ? null : Promise.reject(error)));
          // A state of an older build names no mode: then the patch shows none.
          if (base) await put('a', path, base, state.files[path]?.[3] ?? here ?? '100644');
        }
        if (here) await put('b', path, await readFile(full), here);
      }),
    );
    const ran = runGit(scratch, ['-c', 'core.quotePath=false', 'diff', '--no-index', '--no-prefix', '--no-renames', '--no-ext-diff', 'a', 'b'], { maxBuffer: 256 * 1024 * 1024 });
    if (ran.error || ran.code > 1) return refuse(`Could not run git diff: ${ran.error?.message ?? ran.stderr.trim()}`);
    process.stdout.write(shown(ran.stdout));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (all.length > picked.length) say(`${all.length - picked.length} more changed file(s): kortix config status lists them; kortix config diff <path> shows a part.`);
  return 0;
}

interface Applied {
  version: { id: string };
  noop: boolean;
}

interface SentFile {
  path: string;
  body: { path: string; content?: string; content_base64?: string; mode: SessionTreeMode };
  entry: SessionTreeEntry;
}

const modeOf = (entry: { mode: number }): SessionTreeMode => ((entry.mode & 0o111) !== 0 ? '100755' : '100644');

/** One local file as the API takes it: its text, or its bytes in base64. */
async function fileToSend(root: string, path: string): Promise<SentFile> {
  const full = join(root, ...path.split('/'));
  // One handle: the size, the mode and the bytes are of the same file. A path that is a link by now is refused.
  const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let before: Awaited<ReturnType<typeof handle.stat>>;
  let bytes: Buffer;
  try {
    before = await handle.stat();
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const mode = modeOf(before);
  let text: string | null;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = null;
  }
  return {
    path,
    body: { path, ...(text === null ? { content_base64: bytes.toString('base64') } : { content: text }), mode },
    entry: [sha256(bytes), before.size, before.mtimeMs, mode],
  };
}

const MB = 1024 * 1024;
const megabytes = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

/** Why the edits do not fit one change, with the folders that hold them; null when they fit. */
async function tooMuch(root: string, edits: SessionTreeEdits): Promise<string | null> {
  const written = [...edits.added, ...edits.changed];
  const sizes = new Map(await Promise.all(written.map(async (path) => [path, (await lstat(join(root, ...path.split('/')))).size] as const)));
  const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const paths = countOf(edits);
  if (paths <= SESSION_TREE_SAVE_MAX_FILES && bytes <= SESSION_TREE_SAVE_MAX_BYTES) return null;
  const folders = new Map<string, { files: number; bytes: number }>();
  for (const path of [...written, ...edits.removed]) {
    const parts = path.split('/');
    const folder = parts.length === 1 ? path : parts.slice(0, Math.min(2, parts.length - 1)).join('/');
    const at = folders.get(folder) ?? { files: 0, bytes: 0 };
    folders.set(folder, { files: at.files + 1, bytes: at.bytes + (sizes.get(path) ?? 0) });
  }
  const rows = [...folders].sort(([, a], [, b]) => b.files - a.files || b.bytes - a.bytes);
  return [
    status.err(`One save holds at most ${SESSION_TREE_SAVE_MAX_FILES} files and ${SESSION_TREE_SAVE_MAX_BYTES / MB} MB; this one has ${paths} files and ${megabytes(bytes)}. Nothing was saved.`),
    ...rows.slice(0, 12).map(([folder, at]) => `  ${String(at.files).padStart(6)} files  ${megabytes(at.bytes).padStart(9)}  ${terminalName(folder)}`),
    ...(rows.length > 12 ? [`  and ${rows.length - 12} more`] : []),
    `  Add what is no source (build output, downloads) to ${C.cyan}.gitignore${C.reset}, or save in parts that each work alone:`,
    `  ${C.cyan}kortix config push --only <file or folder> -m "..."${C.reset} (repeat --only). Keep an agent and what it names in one part.`,
  ].join('\n');
}

export async function treePush(ctx: TreeCtx, root: string, opts: { message?: string; only: readonly string[]; json: boolean }): Promise<number> {
  const scope = scopeOf(root, opts.only);
  return locked(ctx, root, 'Nothing was saved.', async (sync) => {
    // Twice at most: a save that lost a race to one on another path of the same files, or to its own earlier try.
    for (let attempt = 1; ; attempt++) {
      if (!(await sync())) return refuse(NO_TREE);
      const state = (await readSessionTreeState(root))!;
      const edits = within(await readSessionTreeEdits(root, state), scope);
      const paths = [...edits.added, ...edits.changed, ...edits.removed];
      if (!paths.length) {
        say(`Nothing to push: the files equal version ${shown(state.version)}.`);
        return 0;
      }
      const behind = paths.filter((path) => Object.hasOwn(state.behind, path)).sort();
      if (behind.length) return conflict(root, state, behind, sync);
      const refusal = await tooMuch(root, edits);
      if (refusal) {
        warn(refusal);
        return 1;
      }
      const files = await Promise.all([...edits.added, ...edits.changed].sort().map((path) => fileToSend(root, path)));
      const body = { files: files.map((file) => file.body), removes: edits.removed, base: state.version, message: opts.message ?? `Edit ${paths.length} file(s)` };
      let result: Applied;
      try {
        result = await ctx.client.post<Applied>(`/workspaces/${encodeURIComponent(ctx.projectId)}/config/changes`, body);
      } catch (err) {
        const refused = err instanceof ApiError ? ((err.body ?? null) as { code?: unknown; paths?: unknown } | null) : null;
        if (attempt === 1 && err instanceof ApiError && err.status === 409 && refused?.code === 'config_conflict') continue;
        const code = ctx.surface(err);
        explain(refused, edits);
        return code;
      }
      // Only what was sent is saved: a file edited since then stays an edit.
      const saved = { ...state.files };
      for (const file of files) saved[file.path] = file.entry;
      for (const path of edits.removed) delete saved[path];
      await writeSessionTreeState(root, { ...state, files: saved });
      if (opts.json) emitJson(result);
      else if (result.noop) say(`Nothing changed: the workspace already holds these files (version ${shown(result.version.id)}).`);
      else say(`${status.ok(`Saved version ${shown(result.version.id)}`)}: ${files.length} written, ${edits.removed.length} removed.`);
      // The tree moves to the saved version. Saved is saved: when this fails, the next command does it.
      await sync().catch(() => null);
      return 0;
    }
  });
}

/** After a refusal is printed: the files it names, and the way on. */
function explain(refused: { code?: unknown; paths?: unknown } | null, edits: SessionTreeEdits): void {
  if (!refused) return;
  const paths = Array.isArray(refused.paths) ? refused.paths.filter((path): path is string => typeof path === 'string') : [];
  if (paths.length) warn(`  Files: ${paths.slice(0, 50).map(shown).join(', ')}${paths.length > 50 ? `, and ${paths.length - 50} more` : ''}`);
  if (refused.code === 'config_file_not_found' && edits.added.length) {
    warn(`  A new file of yours may have the name of one this agent may not read: ${edits.added.slice(0, 50).map(shown).join(', ')}`);
  }
  if (refused.code === 'config_level_insufficient' || refused.code === 'config_file_not_found') {
    warn(`  Nothing was saved. ${C.cyan}kortix config push --only <file or folder>${C.reset} saves the others.`);
  }
}

/** Keep each file of `behind` as `.mine` and take the workspace's; exit 1. */
async function conflict(root: string, state: SessionTreeState, behind: string[], sync: () => Promise<SessionTreeSync | null>): Promise<number> {
  const kept = behind.filter((path) => keepMine(root, path));
  const next: SessionTreeState = { ...state, files: { ...state.files }, behind: { ...state.behind }, pending: {} };
  for (const path of behind) {
    delete next.files[path];
    delete next.behind[path];
  }
  // The state first: a command that dies here leaves files that are read as edits, never as saved.
  await writeSessionTreeState(root, next);
  for (const path of kept) await unlink(join(root, ...path.split('/')));
  const synced = await sync().catch(() => null);
  warn(status.err(`${behind.length} file(s) changed here and in the workspace: ${behind.map(shown).join(', ')}. Nothing was saved.`));
  warn(`  Yours are in <path>${MINE_SUFFIX} (${kept.map(shown).join(', ') || 'none'}); the workspace's ${synced ? `are in place (version ${shown(synced.version)})` : `come with ${C.cyan}kortix config pull${C.reset}`}.`);
  warn(`  Merge them, delete the ${MINE_SUFFIX} copies, then run ${C.cyan}kortix config push${C.reset} again.`);
  return 1;
}
