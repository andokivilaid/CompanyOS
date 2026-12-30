/**
 * A session's Workspace Volume as files: the Platinum volume `kws-<session_id>`
 * that every box of the session mounts at /workspace
 * (platform/services/workspace-volume.ts), read and written through the
 * Platinum volumes API instead of through a box.
 *
 * Reads never need a box: a session whose box never started, is stopped, or
 * failed to boot still lists, previews and downloads its files. A box saves
 * its writes to the volume when it stops. Before reading a stopped volume,
 * wait for a healthy snapshot by refusing the read while the merge is pending.
 *
 * While a box runs, every read is from the volume too. A running box's writes
 * reach the volume only when it commits, so a read first commits them
 * (`POST /v1/volumes/:v/commit`, measured 345-461 ms; a file the box wrote a
 * moment before answered 404 without it and 200 after it, 5 of 5). Reads that
 * start together share one commit (a list and the previews it opens); a read
 * never joins a commit that started before it, so it sees the box's newest
 * writes (a reuse window served a box edit made just before the read stale).
 *
 * Writes stay with the running box, its one live copy: a write is refused with 409
 * `workspace_volume_mounted` unless all of these hold:
 * - no box of the session is starting or running (`session_sandboxes`);
 * - Platinum counts no live mount of the volume;
 * - the volume syncs in `drive` mode, or no box mounts it at all. A box that
 *   mounts a `git` volume is its one writer and does not take a write the API
 *   made after its mount; a `drive` volume does (measured on Platinum,
 *   2026-12-14: a file written, one edited, one renamed and a folder made
 *   while the box was stopped all showed in the resumed box, and stayed);
 * - every write of a box is in the volume: no mount holds unsaved writes, and
 *   each mount's newest commit landed. A box commits its working copy as a
 *   `side` commit on the one before (`base_id`); the merge job lands a mount's
 *   newest one on the head, leaves the older ones it supersedes, and never
 *   merges one that changes nothing (a stop after no change), whose base then
 *   holds the box's writes. A commit whose files equal the head's at the
 *   time it was made landed too: a box that caught up with the API's writes
 *   commits them back, and nothing merges (measured: an empty diff from the
 *   head, no merge, an empty queue). Later API writes move the head past it.
 *   The last one merges about a second after the stop (measured: the mount
 *   parked at 1.9 s, the merge landed at 2.5 s); a write in that window made
 *   Platinum keep both versions, the box's as a `(conflict …)` copy.
 */
import { sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import type { FindMatch } from '@kortix/sdk';
import { searchIndexedWorkspaceEntries, toWorkspaceSearchEntry } from '@kortix/sdk/workspace-search';
import { RE2JS } from 're2js';
import { openWorkspaceRegexScanner } from './workspace-volume-regex-scanner';

import {
  DriveStorageError,
  type DriveVolume,
  getDriveVolume,
  listVolumeCommits,
  listVolumeFiles,
  listVolumeFilesPage,
  statVolumeFile,
  type VolumeEntry,
  listVolumeMounts,
  type VolumeCommit,
  type VolumeMount,
  makeVolumeFolder,
  moveVolumeFile,
  readVolumeFile,
  removeVolumeFile,
  volumeChangesBetween,
  volumeHealth,
  writeVolumeFile,
} from '../../drives/volumes';
import { checkWorkspaceIdentity, commitWorkspace } from '../../platform/services/workspace-checkpoint';
import { recordedWorkspaceVolume, volumeOrigin, WORKSPACE_VOLUME_MOUNT, WORKSPACE_VOLUME_SESSION_KEY, type WorkspaceVolume } from '../../platform/services/workspace-volume';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { logWindowDecision } from '../../shared/log-window';
import { PlatinumHttpError } from '../../shared/platinum';
import { TimeoutError, withTimeout } from '../../shared/with-timeout';
import { assertUploadName, assertUploadType, UPLOAD_SNIFF_BYTES } from '../../shared/upload-type-policy';
import { PROVIDER_REMOVED_KEY } from '../reaping/archived-box-removal';

/**
 * The session's box, as far as its Workspace Volume is concerned.
 * `none`: no box ever started, or Platinum removed the last one.
 * `stopped`: a box exists and is not running (stopped, or failed).
 * `running`: a box is starting or running.
 */
type WorkspaceBoxState = 'none' | 'stopped' | 'running';

interface WorkspaceVolumeView {
  /** The Platinum volume, `kws-<session_id>`. */
  name: string;
  /** Its Platinum region; null = the home region. */
  region: string | null;
  /** Where every box of the session mounts it. */
  mount: typeof WORKSPACE_VOLUME_MOUNT;
  box: WorkspaceBoxState;
  /** True when a write goes to the volume now; false: write through the box. */
  writable: boolean;
}

/** A refusal the routes answer with: status, stable code, sentence. */
export class WorkspaceVolumeFilesError extends Error {
  readonly retryAfterSeconds?: number;
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    readonly code: string,
    message: string,
    options?: ErrorOptions & { retryAfterSeconds?: number },
  ) {
    super(message, options);
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.name = 'WorkspaceVolumeFilesError';
  }
}

const WORKSPACE_VOLUME_MOUNTED_MESSAGE =
  'This session’s computer has its workspace open. Change its files through the computer while it runs.';

/**
 * The volume does not hold the box's newest writes yet. 409: a box that stops
 * or starts, which ends by itself. 503: storage failed, or says the volume is
 * not well.
 */
function syncPending(status: 409 | 503, cause?: unknown): WorkspaceVolumeFilesError {
  return new WorkspaceVolumeFilesError(status, 'workspace_volume_sync_pending', 'The workspace volume is not ready to read yet. Try again shortly.', { cause, retryAfterSeconds: 2 });
}

/** The public box state of one `session_sandboxes` row. */
function workspaceBoxState(row: { status: string; metadata: Record<string, unknown> | null }): WorkspaceBoxState {
  if (row.status === 'provisioning' || row.status === 'active') return 'running';
  // An archived box mounts the volume until Platinum confirms it removed.
  if (row.status === 'archived' && row.metadata?.[PROVIDER_REMOVED_KEY]) return 'none';
  return 'stopped';
}

/**
 * Newest commits read to tell whether a mount's newest commit is merged. A
 * commit older than these may have merged long ago or still wait in the merge
 * queue (a stop whose merge failed while API writes moved the head): absence
 * proves nothing, so Platinum's health decides it.
 */
const RECENT_COMMITS = 20;

/**
 * Whether a write may go to the volume (the header's conditions), from the box
 * state, the volume, its mounts and its newest commits (box commits included).
 * Answers `true`, `false`, or the newest commits that did not land, each with
 * the head commit of its time (the newest on the head made before it), whose
 * files the caller compares ({@link sameFiles}) to decide; for a commit not
 * among `recent` the caller asks Platinum's health instead.
 */
function workspaceVolumeWritable(
  box: WorkspaceBoxState,
  info: { sync_mode?: string; live_mounts?: number },
  mounts: Pick<VolumeMount, 'unsaved' | 'lastCommitId'>[],
  recent: Pick<VolumeCommit, 'id' | 'on_head' | 'merged_from' | 'base_id' | 'stats' | 'created_at'>[],
): boolean | Array<{ commit: string; headThen: string | null }> {
  if (box === 'running' || (info.live_mounts ?? 0) > 0) return false;
  if (box !== 'none' && info.sync_mode !== 'drive') return false;
  if (mounts.some((m) => m.unsaved)) return false;
  const byId = new Map(recent.map((c) => [c.id, c]));
  const merged = new Set(recent.flatMap((c) => (c.on_head ? [c.id, ...(c.merged_from ?? [])] : [])));
  /** The commit whose files hold the mount's writes and did not land on the head (or is not among `recent`), or null when they did. */
  const unlanded = (id: string | null | undefined): string | null => {
    for (let hops = 0; id && hops <= recent.length; hops++) {
      if (merged.has(id)) return null;
      const commit = byId.get(id);
      if (!commit) return id;
      if ((commit.stats?.changed_paths ?? 1) + (commit.stats?.deleted_paths ?? 1) > 0) return id;
      id = commit.base_id;
    }
    return id ?? null;
  };
  const pending = mounts.map((m) => unlanded(m.lastCommitId)).filter((id): id is string => id !== null);
  if (pending.length === 0) return true;
  /** The head when `id` was made: the newest commit on the head made before it, among `recent`. */
  const headThen = (id: string): string | null => {
    const made = byId.get(id)?.created_at ?? '';
    const before = recent.filter((c) => c.on_head && c.created_at <= made).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    return before[0]?.id ?? null;
  };
  return pending.map((commit) => ({ commit, headThen: headThen(commit) }));
}

/** True when two commits hold the same files: nothing between them. */
async function sameFiles(at: DriveVolume, from: string | null, to: string): Promise<boolean> {
  if (!from) return false;
  for await (const _change of volumeChangesBetween(at, from, to, { signal: AbortSignal.timeout(15_000), maxPages: 1 })) return false;
  return true;
}

async function readBoxState(sessionId: string): Promise<WorkspaceBoxState | null> {
  const [row] = await db
    .select({ status: sessionSandboxes.status, metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(eq(sessionSandboxes.sessionId, sessionId))
    .limit(1);
  return row ? workspaceBoxState(row) : null;
}

/** Only absence of the server-managed record means a legacy session. A bad record cannot select the box. */
async function volumeOf(sessionId: string, metadata: unknown): Promise<WorkspaceVolume> {
  if (!(metadata && typeof metadata === 'object' && WORKSPACE_VOLUME_SESSION_KEY in metadata)) {
    throw new WorkspaceVolumeFilesError(404, 'no_workspace_volume', 'This session keeps its files on its computer, not on a workspace volume.');
  }
  const record = metadata[WORKSPACE_VOLUME_SESSION_KEY];
  const volume = recordedWorkspaceVolume(sessionId, metadata);
  const hasCopyId = record !== null && typeof record === 'object' && 'copyId' in record;
  if (!volume || (hasCopyId && (!volume.copyId || volume.copyId.trim() !== volume.copyId))) {
    throw new WorkspaceVolumeFilesError(503, 'workspace_volume_invalid', 'This session’s workspace volume record is invalid.');
  }
  if (volume.copyId) {
    try {
      await checkWorkspaceIdentity(volume.name, volume.copyId, volumeOrigin(volume), volume.location ?? undefined);
    } catch (error) {
      logRefusal('identity', { ...storageRefusal(error) });
      throw new WorkspaceVolumeFilesError(503, 'workspace_volume_unavailable', 'This session’s workspace volume could not be verified.', { cause: error });
    }
  }
  return volume;
}

type CommitSlot = { startedAt: number; running: Promise<void>; next?: Promise<void> };
// replica-local: per volume, the commit in flight (and when it started) and the
// one queued after it, so reads that overlap on this process share commits;
// another process commits for its own reads.
const commits = new Map<string, CommitSlot>();

/** Start a commit of the volume; it is the one in flight until it settles. */
function startCommit(volume: WorkspaceVolume): Promise<void> {
  const at = storage(volume);
  const key = commitKey(at);
  const startedAt = performance.now();
  const running = commitWorkspace(at.name, volumeOrigin(volume)).then(() => undefined);
  const slot: CommitSlot = { startedAt, running };
  commits.set(key, slot);
  const clear = () => {
    if (commits.get(key) === slot) commits.delete(key);
  };
  slot.running.then(clear, clear);
  return slot.running;
}

/**
 * Commit a running box's writes so a read sees them. The read waits for a
 * commit that started after its request arrived (`requestedAt`, a
 * `performance.now()` time): reads that arrive together share one, and a read
 * that finds an older commit in flight (it may predate the box's newest write)
 * joins the one queued after it, which every such read shares.
 *
 * A box that stops or starts while the read runs makes storage refuse the
 * commit, or merge the box's last one for a second or two after the stop. The
 * read looks again for up to {@link freshenWaitMs}. After that it is refused:
 * the volume's older snapshot is never answered as the current files.
 */
async function freshen(sessionId: string, volume: WorkspaceVolume, requestedAt: number): Promise<void> {
  const began = performance.now();
  for (let look = 0; ; look++) {
    let behind: Behind | null;
    try {
      // A shared checkpoint can take 120s (including the older queued one),
      // but this HTTP read must yield before the server's 25s deadline. Keep
      // the checkpoint running for other readers; never serve its old snapshot.
      behind = await withTimeout(whatIsMissing(sessionId, volume, requestedAt), Math.max(1, (freshenWaitMs || 8_000) - (performance.now() - began)), 'Workspace freshness');
    } catch (cause) {
      if (!(cause instanceof TimeoutError)) throw cause;
      logRefusal('pending', { session_id: sessionId, waited_ms: Math.round(performance.now() - began), reason: 'freshness_timeout' }, 'info');
      throw syncPending(503, cause);
    }
    const waited = Math.round(performance.now() - began);
    if (!behind) {
      if (look > 0) logger.info('[workspace-volume] a read waited for the box’s last writes', { session_id: sessionId, waited_ms: waited, looks: look + 1 });
      return;
    }
    const wait = Math.min(FRESHEN_STEP_MS * 2 ** look, 1_000);
    if (behind.passes && waited + wait <= freshenWaitMs) {
      await Bun.sleep(wait);
      continue;
    }
    logRefusal(behind.expected ? 'pending' : 'failed', { session_id: sessionId, waited_ms: waited, ...behind.said }, behind.expected ? 'info' : 'warn');
    throw syncPending(behind.expected ? 409 : 503, behind.cause);
  }
}

const FRESHEN_STEP_MS = 250;
let freshenWaitMs = 8_000;
/** Tests shorten the wait; null sets the real one. */
export function setFreshenWaitForTests(ms: number | null): void {
  freshenWaitMs = ms ?? 8_000;
}
/** A stopped box's last commit merges in seconds. One older than this no longer passes by itself. */
const MERGE_EXPECTED_S = 120;

interface Behind {
  /** Another look can find the writes there. */
  passes: boolean;
  /** The box stops or starts: nothing failed. */
  expected: boolean;
  /** What storage said, for the log. */
  said: Record<string, unknown>;
  cause?: unknown;
}

/** One look: commit a running box's writes, or ask whether a stopped box's landed. Null: the volume holds them all. */
async function whatIsMissing(sessionId: string, volume: WorkspaceVolume, requestedAt: number): Promise<Behind | null> {
  let box = await readBoxState(sessionId);
  const at = storage(volume);
  if (box === 'running') {
    try {
      await sharedCommit(volume, at, requestedAt);
    } catch (cause) {
      // A definite answer: the next commit covers every write before it. A lost answer or a job nobody can follow is not asked again.
      if (!(cause instanceof PlatinumHttpError)) return { passes: false, expected: false, said: storageRefusal(cause), cause };
      const boxMoves = (cause.status === 404 && cause.code === 'mount_not_found') || (cause.status === 409 && cause.code === 'volume_busy');
      return { passes: boxMoves || cause.status >= 500, expected: boxMoves, said: storageRefusal(cause), cause };
    }
    box = await readBoxState(sessionId);
  }
  // The provider health check is read-only and knows about the final merge
  // even after stop or removal. With no sandbox row there is no final commit.
  if (box === null || box === 'running') return null;
  const { status, reason, ageSeconds } = await volumeHealth(at);
  if (status === 'ok') return null;
  const merging = reason === 'mount_unflushed' && (ageSeconds ?? 0) < MERGE_EXPECTED_S;
  return { passes: status !== 'stuck', expected: merging, said: { health: status, reason, age_s: ageSeconds } };
}

/** Wait for a commit that started after `requestedAt`: the one in flight, the one queued after it, or a new one. */
async function sharedCommit(volume: WorkspaceVolume, at: DriveVolume, requestedAt: number): Promise<void> {
  const slot = commits.get(commitKey(at));
  if (!slot) return startCommit(volume);
  if (slot.startedAt >= requestedAt) return slot.running;
  const next = () => startCommit(volume);
  return (slot.next ??= slot.running.then(next, next));
}

/** What storage answered, without its text: that can name files. */
function storageRefusal(err: unknown): Record<string, unknown> {
  if (err instanceof PlatinumHttpError) return { storage_status: err.status, storage_code: err.code ?? null };
  return { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
}

/** One line per kind and code in ten minutes; the rest are counted. */
function logRefusal(kind: 'identity' | 'pending' | 'failed', said: Record<string, unknown>, level: 'info' | 'warn' = 'warn'): void {
  const code = said.storage_code ?? said.reason ?? said.error ?? 'none';
  const { log, suppressed } = logWindowDecision(`workspace-volume ${kind} ${String(code)}`, Date.now());
  if (!log) return;
  const line =
    kind === 'identity' ? 'a session’s volume could not be verified'
    : kind === 'pending' ? 'a read was refused while the box stops or starts'
    : 'a read was refused: storage does not hold the box’s newest writes';
  logger[level](`[workspace-volume] ${line}`, { ...said, suppressed });
}

/** The same identity and control plane that the box uses for its mount. */
function storage(volume: WorkspaceVolume): DriveVolume {
  return { name: volume.copyId ?? volume.name, region: volume.location, unfenced: true };
}

function commitKey(at: DriveVolume): string {
  return `${at.region ?? ''}/${at.name}`;
}

/** The box state and write verdict. A running box cannot accept a direct volume write. */
async function writeVerdict(sessionId: string, volume: WorkspaceVolume): Promise<{ box: WorkspaceBoxState; writable: boolean }> {
  const box = (await readBoxState(sessionId)) ?? 'none';
  if (box === 'running') return { box, writable: false };
  const at = storage(volume);
  const [info, mounts, recent] = await Promise.all([getDriveVolume(at), listVolumeMounts(at), listVolumeCommits(at, RECENT_COMMITS, { includeSide: true, signal: AbortSignal.timeout(15_000) })]);
  const verdict = workspaceVolumeWritable(box, info, mounts, recent);
  if (typeof verdict === 'boolean') return { box, writable: verdict };
  const read = new Set(recent.map((c) => c.id));
  let health: Promise<boolean> | undefined;
  const healthy = () => (health ??= volumeHealth(at).then(({ status }) => status === 'ok'));
  // A commit older than the commits read: only Platinum knows whether its merge is still queued.
  const same = await Promise.all(verdict.map(({ commit, headThen }) => (read.has(commit) ? sameFiles(at, headThen, commit) : healthy())));
  return { box, writable: same.every(Boolean) };
}

export async function workspaceVolumeView(sessionId: string, sessionMetadata: unknown): Promise<WorkspaceVolumeView> {
  const volume = await volumeOf(sessionId, sessionMetadata);
  const { box, writable } = await writeVerdict(sessionId, volume);
  return { name: volume.name, region: volume.location, mount: WORKSPACE_VOLUME_MOUNT, box, writable };
}

/**
 * A client path as the volume names it. The client speaks the box's paths:
 * `/workspace/a/b.txt`, `/workspace`, or `a/b.txt` relative to the mount. A
 * path outside the mount, or with a `.` or `..` segment, is refused. A name
 * keeps its spaces: `report.txt ` and `report.txt` are two files.
 */
function volumePath(raw: string | undefined, opts: { allowRoot: boolean }): string {
  const value = raw ?? '';
  const invalid = () => new WorkspaceVolumeFilesError(400, 'invalid_path', 'Invalid path');
  if (value.includes('\0') || value.includes('\\')) throw invalid();
  let rest = value;
  if (value === WORKSPACE_VOLUME_MOUNT || value.startsWith(`${WORKSPACE_VOLUME_MOUNT}/`)) rest = value.slice(WORKSPACE_VOLUME_MOUNT.length);
  else if (value.startsWith('/')) throw invalid();
  const segments = rest.split('/').filter((s) => s !== '');
  if (segments.some((s) => s === '.' || s === '..')) throw invalid();
  if (!opts.allowRoot && segments.length === 0) throw invalid();
  return `/${segments.join('/')}`;
}

/** The box's path of a volume path: `/a/b.txt` → `/workspace/a/b.txt`. */
function mountPath(path: string): string {
  return path === '/' ? WORKSPACE_VOLUME_MOUNT : `${WORKSPACE_VOLUME_MOUNT}${path}`;
}

interface WorkspaceFileEntry {
  name: string;
  /** The box's path: `/workspace/a/b.txt`. */
  path: string;
  type: 'file' | 'directory';
  size: number;
  /** Milliseconds since the epoch, as storage reports it. */
  mtime: number;
}

/** Storage's root holds `lost+found`; no box shows it as a file of the session. */
const HIDDEN_AT_ROOT = new Set(['/lost+found']);
const LIST_TIMEOUT_MS = 30_000;

export async function listWorkspaceFiles(sessionId: string, sessionMetadata: unknown, rawPath: string | undefined, requestedAt: number): Promise<WorkspaceFileEntry[]> {
  const volume = await volumeOf(sessionId, sessionMetadata);
  const path = volumePath(rawPath, { allowRoot: true });
  await freshen(sessionId, volume, requestedAt);
  let entries;
  try {
    // A signal skips the Files listing memo: a box that stopped a moment ago saved files a memoized listing lacks.
    entries = await listVolumeFiles(storage(volume), path, false, AbortSignal.timeout(LIST_TIMEOUT_MS));
  } catch (err) {
    // A volume nothing wrote to yet has no root folder.
    if (path === '/' && err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return [];
    throw err;
  }
  return entries
    .filter((e) => e.type !== 'symlink' && !HIDDEN_AT_ROOT.has(e.path))
    .map((e) => ({
      name: e.path.slice(e.path.lastIndexOf('/') + 1),
      path: mountPath(e.path),
      type: e.type === 'dir' ? ('directory' as const) : ('file' as const),
      size: Number(e.size ?? 0),
      mtime: Number(e.mtime ?? 0),
    }))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1));
}

export async function readWorkspaceFile(sessionId: string, sessionMetadata: unknown, rawPath: string | undefined, requestedAt: number, range?: string): Promise<{ path: string; response: Response }> {
  const began = performance.now();
  let identityMs: number | null = null;
  let freshnessMs: number | null = null;
  let contentMs: number | null = null;
  let stage: 'identity' | 'path' | 'freshness' | 'content' = 'identity';
  let status: number | null = null;
  try {
    const volume = await volumeOf(sessionId, sessionMetadata);
    identityMs = performance.now() - began;
    stage = 'path';
    const path = volumePath(rawPath, { allowRoot: false });
    stage = 'freshness';
    const freshening = performance.now();
    await freshen(sessionId, volume, requestedAt);
    freshnessMs = performance.now() - freshening;
    stage = 'content';
    const reading = performance.now();
    const response = await readVolumeFile(storage(volume), path, range);
    contentMs = performance.now() - reading;
    status = response.status;
    return { path, response };
  } finally {
    const totalMs = performance.now() - began;
    const outcome = status === null ? stage : status >= 400 ? 'http_error' : totalMs >= 1_000 ? 'slow' : 'ok';
    // Fixed keys bound log volume and cardinality. A fast read cannot hide a slow
    // or failed one. No path, IDs, headers, provider text or file bytes are logged.
    const { log, suppressed } = logWindowDecision(`workspace-volume content timing ${outcome}`, Date.now());
    if (log) logger.info('[workspace-volume] content read stage timings', {
      outcome, status, total_ms: Math.round(totalMs),
      incomplete_stage_ms: status === null ? Math.round(totalMs - (identityMs ?? 0) - (freshnessMs ?? 0)) : null,
      identity_ms: identityMs === null ? null : Math.round(identityMs),
      freshness_ms: freshnessMs === null ? null : Math.round(freshnessMs),
      content_headers_ms: contentMs === null ? null : Math.round(contentMs),
      suppressed,
    });
  }
}

/** Metadata only: do not download the file to answer a native image probe. */
export async function statWorkspaceFile(sessionId: string, sessionMetadata: unknown, rawPath: string, requestedAt: number) {
  const volume = await volumeOf(sessionId, sessionMetadata);
  const path = volumePath(rawPath, { allowRoot: false });
  await freshen(sessionId, volume, requestedAt);
  const stat = await statVolumeFile(storage(volume), path);
  if (stat.type !== 'file') throw new WorkspaceVolumeFilesError(404, 'file_not_found', 'File not found');
  return stat;
}

const MAX_SEARCH_PAGES = 10;
/** Paths one request may rank: ranking runs synchronously on the shared event loop. */
const MAX_SEARCH_ENTRIES = 5_000;
const MAX_TEXT_FILE_BYTES = 2_000_000;
const MAX_TEXT_SCAN_BYTES = 16_000_000;
const MAX_TEXT_READS = 256;
const MAX_TEXT_MATCHES = 1_000;
/** Returned highlights are capped separately from matched lines. */
const MAX_TEXT_SUBMATCHES = 1_000;
/** CPU is bounded by terminating the scan worker, including inside one long line. */
const MAX_TEXT_SCAN_MS = 2_000;

function hiddenSearchPath(path: string) {
  return path === '/lost+found' || path.startsWith('/lost+found/') || path.split('/').includes('.git');
}

/** A bounded scan of the current volume, never one call to a sandbox. */
export async function findWorkspaceFiles(
  sessionId: string,
  sessionMetadata: unknown,
  requestedAt: number,
  query: { query?: string; pattern?: string; type?: 'file' | 'directory'; limit?: number },
  requestSignal: AbortSignal,
) {
  const volume = await volumeOf(sessionId, sessionMetadata);
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
  let regex: RE2JS | undefined;
  if (query.pattern !== undefined) {
    try { regex = RE2JS.compile(query.pattern); } catch {
      throw new WorkspaceVolumeFilesError(400, 'invalid_pattern', 'Invalid text search pattern');
    }
  }
  await freshen(sessionId, volume, requestedAt);
  const at = storage(volume);
  const entries: VolumeEntry[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_SEARCH_PAGES && entries.length < MAX_SEARCH_ENTRIES; i++) {
    try {
      const page = await listVolumeFilesPage(at, '/', { recursive: true, cursor, signal });
      for (const entry of page.entries) {
        if (entries.length >= MAX_SEARCH_ENTRIES) break;
        if (entry.type !== 'symlink' && entry.path.startsWith('/') && !hiddenSearchPath(entry.path)) entries.push(entry);
      }
      if (!page.next_cursor || entries.length >= MAX_SEARCH_ENTRIES) break;
      cursor = page.next_cursor;
    } catch (error) {
      if (i === 0 && error instanceof DriveStorageError && error.status === 404 && error.code === 'path_not_found') break;
      throw error;
    }
  }
  if (!regex) {
    const names = entries.map((entry) => toWorkspaceSearchEntry(mountPath(entry.path), entry.type === 'dir'));
    const limit = query.limit ?? 100;
    const selected = query.query?.trim()
      ? searchIndexedWorkspaceEntries(names, query.query, { type: query.type, limit })
      : names.filter((entry) => query.type === undefined || entry.isDir === (query.type === 'directory')).slice(0, limit);
    return selected.map((entry) => `${entry.path.slice(MOUNT_PREFIX_LENGTH)}${!query.type && entry.isDir ? '/' : ''}`);
  }

  const matches: FindMatch[] = [];
  let budget = MAX_TEXT_SCAN_BYTES;
  let reads = 0;
  let submatchesUsed = 0;
  const scanner = openWorkspaceRegexScanner(query.pattern!, MAX_TEXT_SCAN_MS);
  try {
    for (const entry of entries) {
      if (matches.length >= MAX_TEXT_MATCHES || submatchesUsed >= MAX_TEXT_SUBMATCHES || reads >= MAX_TEXT_READS || budget <= 0) break;
      if (entry.type !== 'file' || entry.size <= 0 || entry.size > MAX_TEXT_FILE_BYTES || entry.size > budget) continue;
      // Read a bounded byte range; a file may have grown since the listing.
      const response = await readVolumeFile(at, entry.path, `bytes=0-${entry.size - 1}`, undefined, signal);
      reads++;
      budget -= entry.size;
      if (response.status === 416) { await response.body?.cancel(); continue; }
      const range = response.headers.get('content-range');
      const length = Number(response.headers.get('content-length'));
      if ((range && !range.endsWith(`/${entry.size}`)) || length > entry.size) {
        await response.body?.cancel();
        continue;
      }
      const bytes = await boundedSearchBytes(response, entry.size);
      if (!bytes || bytes.includes(0)) continue;
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { continue; }
      const scanned = await scanner.scan(
        text,
        MAX_TEXT_MATCHES - matches.length,
        MAX_TEXT_SUBMATCHES - submatchesUsed,
        signal,
      );
      // The wall-clock budget or the caller ended the scan: return matches found so far.
      if (!scanned) break;
      submatchesUsed += scanned.submatchesUsed;
      for (const match of scanned.matches) matches.push({ path: entry.path.slice(1), ...match });
    }
  } finally {
    scanner.close();
  }
  return matches;
}

/** Do not buffer a body larger than the listed size, even if storage ignores a range. */
async function boundedSearchBytes(response: Response, size: number): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, offset);
      if (offset + value.byteLength > size) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally { reader.releaseLock(); }
}

const MOUNT_PREFIX_LENGTH = WORKSPACE_VOLUME_MOUNT.length + 1;

/** The volume of a write, refused unless {@link workspaceVolumeWritable}. */
async function writableVolume(sessionId: string, sessionMetadata: unknown): Promise<DriveVolume> {
  const volume = await volumeOf(sessionId, sessionMetadata);
  if (!(await writeVerdict(sessionId, volume)).writable) {
    throw new WorkspaceVolumeFilesError(409, 'workspace_volume_mounted', WORKSPACE_VOLUME_MOUNTED_MESSAGE);
  }
  return storage(volume);
}

export async function writeWorkspaceFile(
  sessionId: string,
  sessionMetadata: unknown,
  rawPath: string | undefined,
  body: Uint8Array<ArrayBuffer>,
  opts: { overwrite: boolean; ifMatch?: string; mime?: string },
): Promise<{ path: string; size: number; version?: string }> {
  const path = volumePath(rawPath, { allowRoot: false });
  // The upload type policy judges the path the bytes land at (`a.exe/` lands at `a.exe`).
  assertUploadType({ surface: 'workspace_file', filename: mountPath(path), mime: opts.mime, head: body.subarray(0, UPLOAD_SNIFF_BYTES) });
  const { overwrite, ifMatch } = opts;
  const written = await writeVolumeFile(await writableVolume(sessionId, sessionMetadata), path, body, { overwrite, ...(ifMatch ? { ifMatch } : {}) });
  return { path: mountPath(path), size: written.size, ...(written.version ? { version: written.version } : {}) };
}

export async function makeWorkspaceFolder(sessionId: string, sessionMetadata: unknown, rawPath: string | undefined): Promise<string> {
  const path = volumePath(rawPath, { allowRoot: false });
  await makeVolumeFolder(await writableVolume(sessionId, sessionMetadata), path);
  return mountPath(path);
}

export async function moveWorkspaceFile(sessionId: string, sessionMetadata: unknown, rawFrom: string | undefined, rawTo: string | undefined): Promise<{ from: string; to: string }> {
  const from = volumePath(rawFrom, { allowRoot: false });
  const to = volumePath(rawTo, { allowRoot: false });
  if (to === from || to.startsWith(`${from}/`)) throw new WorkspaceVolumeFilesError(400, 'invalid_move', 'A folder cannot move into itself');
  // A checked file is not renamed to a name the upload type policy refuses, as the box's rename is checked.
  assertUploadName({ surface: 'workspace_file', filename: mountPath(to) });
  await moveVolumeFile(await writableVolume(sessionId, sessionMetadata), from, to);
  return { from: mountPath(from), to: mountPath(to) };
}

export async function removeWorkspaceFile(sessionId: string, sessionMetadata: unknown, rawPath: string | undefined, recursive: boolean): Promise<string> {
  const path = volumePath(rawPath, { allowRoot: false });
  await removeVolumeFile(await writableVolume(sessionId, sessionMetadata), path, recursive);
  return mountPath(path);
}
