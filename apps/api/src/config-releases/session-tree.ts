/**
 * A session's tree (One Tree Plan P2, flag `config_one_tree`): every file of
 * the config volume the session's view reads, config and tree files alike,
 * for the box to lay out in `/workspace`. The contract is
 * `@kortix/shared/workspace-tree`.
 *
 * What a session gets is its view's read set alone, by the rule of the
 * release (`viewReaderAt`, view.ts), decided per file on every request. The
 * use set (files the agent's config names but the agent may not read) is not
 * in the tree: the release ships it for the runtime.
 *
 * Cost. A whole tree reads every file from the volume, so it is built once
 * per view and version and kept in the object store. A box that holds a
 * version gets the changes since, from the volume's diff between the two
 * versions, and only the changed files are read. A box with nothing gets the
 * newest whole tree already built for its view when the head is a small step
 * away, then the step: a save does not make every new session wait for a
 * whole build. A box that holds a version never gets an older one: an agent
 * at work in it would see saved files go back.
 *
 * Bounds: {@link SESSION_TREE_MAX_FILES} and {@link SESSION_TREE_MAX_BYTES}
 * per tree (413, never a part of it); one whole build and two change builds
 * at a time in one process; an answer waits {@link ANSWER_WAIT_MS} for a
 * build, then says `building` while the build goes on.
 */
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import {
  SESSION_TREE_MAX_ARCHIVE_BYTES,
  SESSION_TREE_MAX_BYTES,
  SESSION_TREE_MAX_CHANGED_BYTES,
  SESSION_TREE_MAX_CHANGED_FILES,
  SESSION_TREE_MAX_FILES,
  type SessionTreeAnswer,
  type SessionTreeFile,
  type SessionTreeRequest,
} from '@kortix/shared/workspace-tree';
import { DriveStorageError } from '../drives/volumes';
import { logger } from '../lib/logger';
import { CONFIG_LIST_PAGE_ENTRIES, CONFIG_LISTING_TOO_LARGE_CODE, configFileChanges, configOneTreeFlag, ConfigVersionInvalidError, findConfigVolume, readConfigFileBytes, readConfigTree, VOLUME_VERSION_ID, type GitBackedProject } from '../projects/surface';
import { errorMessage } from '../shared/error-message';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { getSessionTreeStore, sessionTreeProjectPrefix, sessionTreeViewPrefix, TREE_ARCHIVE_TYPE, type SessionTreeStore } from './session-tree-store';
import { viewReaderAt, viewVersion, type ConfigView } from './view';
import { sessionViewAt } from './view-governance';
import { classified, fileMode, TAR_END, tarEntry } from './volume-release';

type TreeProject = GitBackedProject & { metadata?: unknown };
interface TreeSession {
  agentName: string | null;
  createdBy: string | null;
}

/** Past the bounds of one tree. */
export class SessionTreeTooLargeError extends Error {
  constructor(
    readonly files: number,
    readonly bytes: number,
  ) {
    super(`This session may read ${files} files (${bytes} bytes) of the workspace; one tree holds at most ${SESSION_TREE_MAX_FILES} files and ${SESSION_TREE_MAX_BYTES} bytes`);
    this.name = 'SessionTreeTooLargeError';
  }
}

/** The tree is not ready: a build runs, or waits for a free slot. */
export class SessionTreeBuildingError extends Error {
  constructor() {
    super("The session's files are being prepared. Try again in a few seconds.");
    this.name = 'SessionTreeBuildingError';
  }
}

const READ_CONCURRENCY = 16;
let bounds = { answerWaitMs: 15_000, maxFiles: SESSION_TREE_MAX_FILES, maxBytes: SESSION_TREE_MAX_BYTES, maxChangedFiles: SESSION_TREE_MAX_CHANGED_FILES, maxChangedBytes: SESSION_TREE_MAX_CHANGED_BYTES };
/** For tests: other bounds, or the defaults. */
export function __setSessionTreeBoundsForTests(next?: Partial<typeof bounds>): void {
  bounds = { answerWaitMs: 15_000, maxFiles: SESSION_TREE_MAX_FILES, maxBytes: SESSION_TREE_MAX_BYTES, maxChangedFiles: SESSION_TREE_MAX_CHANGED_FILES, maxChangedBytes: SESSION_TREE_MAX_CHANGED_BYTES, ...next };
}

/** `running` jobs at once, first come first served; past `waiting` more, {@link SessionTreeBuildingError}. */
class Slots {
  private free: number;
  private readonly queue: Array<() => void> = [];
  constructor(
    running: number,
    private readonly waiting: number,
  ) {
    this.free = running;
  }
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free -= 1;
    else {
      if (this.queue.length >= this.waiting) throw new SessionTreeBuildingError();
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    try {
      return await work();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free += 1;
    }
  }
}
const wholeSlots = new Slots(1, 16);
const changeSlots = new Slots(2, 64);

// ─── one archive and its file list ───────────────────────────────────────────

/** A file to put in an archive: its path and git mode. */
type Selected = { path: string; mode: string };
interface Manifest {
  files: SessionTreeFile[];
  removed: string[];
}
interface Built extends Manifest {
  archive: Buffer;
}

/** Read `selected` at `version` and pack them. One batch of files is in memory at a time, and the packed bytes. */
async function pack(project: TreeProject, version: string, selected: readonly Selected[], removed: string[]): Promise<Built> {
  const cv = await findConfigVolume(project.projectId);
  if (!cv) throw new ConfigVersionInvalidError(version, 'this workspace has no config volume');
  const gzip = createGzip({ level: 6 });
  const chunks: Buffer[] = [];
  let packed = 0;
  gzip.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    packed += chunk.length;
  });
  const ended = new Promise<void>((resolve, reject) => gzip.once('end', resolve).once('error', reject));
  ended.catch(() => undefined);
  const files: SessionTreeFile[] = [];
  let bytes = 0;
  try {
    for (let at = 0; at < selected.length; at += READ_CONCURRENCY) {
      const batch = selected.slice(at, at + READ_CONCURRENCY);
      const read = await mapWithConcurrency(batch, READ_CONCURRENCY, async ({ path }) => Buffer.from(await classified(project.projectId, readConfigFileBytes(cv, path, { at: version }))));
      for (const [i, content] of read.entries()) {
        const { path, mode } = batch[i]!;
        bytes += content.length;
        // The listing named the sizes; this is the bound on what was really read.
        if (bytes > bounds.maxBytes || packed > SESSION_TREE_MAX_ARCHIVE_BYTES) throw new SessionTreeTooLargeError(selected.length, bytes);
        files.push([path, mode === '100755' ? '100755' : '100644', createHash('sha256').update(content).digest('hex'), content.length]);
        for (const part of tarEntry(path, mode, content)) if (part.length && !gzip.write(part)) await new Promise<void>((resolve) => gzip.once('drain', resolve));
      }
    }
    gzip.end(TAR_END);
    await ended;
  } finally {
    gzip.destroy();
  }
  if (packed > SESSION_TREE_MAX_ARCHIVE_BYTES) throw new SessionTreeTooLargeError(selected.length, bytes);
  return { files, removed, archive: Buffer.concat(chunks) };
}

// replica-local: the builds running in THIS process by object key, so concurrent sessions of one view share one.
const flights = new Map<string, Promise<Manifest>>();
// replica-local: the last file lists built or read here; a version and a view never change, so a miss reads the store again.
const manifests = new Map<string, Manifest>();
const MAX_MANIFESTS = 16;

/** For tests: forget what this process built. */
export function __clearSessionTreesForTests(): void {
  flights.clear();
  manifests.clear();
}

function remember(key: string, manifest: Manifest): Manifest {
  manifests.delete(key);
  manifests.set(key, manifest);
  while (manifests.size > MAX_MANIFESTS) manifests.delete(manifests.keys().next().value!);
  return manifest;
}

const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;

/** The stored file list at `key`, or null (none, or a store that does not answer). */
async function storedManifest(store: SessionTreeStore, key: string): Promise<Manifest | null> {
  const known = manifests.get(key);
  if (known) return known;
  try {
    const bytes = await store.read(`${key}.json`, MANIFEST_MAX_BYTES);
    if (!bytes) return null;
    const { files, removed } = JSON.parse(Buffer.from(bytes).toString('utf8')) as Manifest;
    return remember(key, { files, removed });
  } catch (error) {
    logger.warn('[session-tree] the store did not answer; building from the config volume', { key, error: errorMessage(error) });
    return null;
  }
}

/** The file list at `key`: stored, or built now and stored. Concurrent calls share one build. */
function ensure(store: SessionTreeStore, key: string, build: () => Promise<Built>): Promise<Manifest> {
  let flight = flights.get(key);
  if (!flight) {
    flight = (async () => {
      const stored = await storedManifest(store, key);
      if (stored) return stored;
      const { archive, files, removed } = await build();
      try {
        await store.put(`${key}.tar.gz`, archive, TREE_ARCHIVE_TYPE);
        await store.put(`${key}.json`, Buffer.from(JSON.stringify({ files, removed })), 'application/json');
      } catch (error) {
        // The archive route builds it again when the store cannot serve it.
        logger.warn('[session-tree] could not store a tree', { key, error: errorMessage(error) });
      }
      return remember(key, { files, removed });
    })().finally(() => flights.delete(key));
    flights.set(key, flight);
  }
  return flight;
}

/** `work`, or {@link SessionTreeBuildingError} after the answer's wait. The work goes on. */
async function withinAnswer<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SessionTreeBuildingError()), bounds.answerWaitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ─── what a view holds ───────────────────────────────────────────────────────

const LISTING_MAX_PAGES = 10;

/** Every file of `version` the view reads. Throws {@link SessionTreeTooLargeError} past the bounds, before any file is read. */
async function selectWhole(project: TreeProject, version: string, readable: (path: string) => boolean): Promise<Selected[]> {
  const cv = await findConfigVolume(project.projectId);
  if (!cv) throw new ConfigVersionInvalidError(version, 'this workspace has no config volume');
  const listed = await classified(project.projectId, readConfigTree(cv, { at: version, maxPages: LISTING_MAX_PAGES })).catch((error: unknown) => {
    if (error instanceof DriveStorageError && error.code === CONFIG_LISTING_TOO_LARGE_CODE) throw new SessionTreeTooLargeError(LISTING_MAX_PAGES * CONFIG_LIST_PAGE_ENTRIES, 0);
    throw error;
  });
  const entries = listed.filter((entry) => readable(entry.path));
  const bytes = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  if (entries.length > bounds.maxFiles || bytes > bounds.maxBytes) throw new SessionTreeTooLargeError(entries.length, bytes);
  return entries.map((entry) => ({ path: entry.path, mode: fileMode(entry.mode) }));
}

/**
 * What changed for the view between two versions, or null when that is more
 * than one `changes` answer carries (or `since` is no version of this
 * volume): the box then takes the whole tree. A path the view does not read
 * is never named.
 */
async function selectChanges(project: TreeProject, since: string, version: string, readable: (path: string) => boolean): Promise<{ selected: Selected[]; removed: string[] } | null> {
  const cv = await findConfigVolume(project.projectId);
  if (!cv) return null;
  const selected = new Map<string, Selected>();
  const removed = new Set<string>();
  let bytes = 0;
  try {
    for await (const change of configFileChanges(cv, since, version, { maxPages: 1 })) {
      if (!readable(change.path)) continue;
      if (change.to) {
        selected.set(change.path, { path: change.path, mode: fileMode(change.to.mode) });
        bytes += change.to.size;
      } else removed.add(change.path);
      if (selected.size + removed.size > bounds.maxChangedFiles || bytes > bounds.maxChangedBytes) return null;
    }
  } catch (error) {
    if (error instanceof ConfigVersionInvalidError || (error instanceof DriveStorageError && error.code === 'diff_too_large')) return null;
    return classified(project.projectId, Promise.reject(error));
  }
  return { selected: [...selected.values()], removed: [...removed].filter((path) => !selected.has(path)) };
}

const wholeKey = (project: TreeProject, view: ConfigView, version: string) => `${sessionTreeViewPrefix(project.projectId, view.key)}${version}`;
const changesKey = (project: TreeProject, view: ConfigView, since: string, version: string) => `${wholeKey(project, view, version)}-from-${since}`;

async function buildWhole(project: TreeProject, view: ConfigView, version: string): Promise<Built> {
  return wholeSlots.run(async () => pack(project, version, await selectWhole(project, version, await viewReaderAt(project, view, version)), []));
}

function ensureWhole(store: SessionTreeStore, project: TreeProject, view: ConfigView, version: string): Promise<Manifest> {
  return ensure(store, wholeKey(project, view, version), async () => {
    const built = await buildWhole(project, view, version);
    void prune(store, project.projectId);
    return built;
  });
}

/** The changes between two versions, stored or built; null: take the whole tree. */
async function ensureChanges(store: SessionTreeStore, project: TreeProject, view: ConfigView, since: string, version: string): Promise<Manifest | null> {
  // The agents and skills IAM closes to an owner are read per version: a path can change side with no change of its own.
  if (view.closed) return null;
  const key = changesKey(project, view, since, version);
  const stored = flights.has(key) ? null : await storedManifest(store, key);
  if (stored) return stored;
  const step = await selectChanges(project, since, version, view.readable);
  if (!step) return null;
  return ensure(store, key, () => changeSlots.run(() => pack(project, version, step.selected, step.removed)));
}

const VERSION_JSON = /\/(vc_[0-9A-Z]{26})\.json$/i;

/** The newest version whose whole tree is stored for the view, other than `head`; null when there is none. */
async function newestStored(store: SessionTreeStore, project: TreeProject, view: ConfigView, head: string): Promise<string | null> {
  try {
    const found = await store.list(sessionTreeViewPrefix(project.projectId, view.key));
    // A version id is a ULID: byte order is time order.
    return found.flatMap(({ key }) => VERSION_JSON.exec(key)?.[1] ?? []).filter((version) => version !== head).sort().at(-1) ?? null;
  } catch (error) {
    logger.warn('[session-tree] the store did not list its trees', { project_id: project.projectId, error: errorMessage(error) });
    return null;
  }
}

const KEEP_WHOLE = 20;
const KEEP_CHANGES = 60;

/** Keep the newest trees of a project (each is an archive and its list); a deleted one is built again when asked for. */
async function prune(store: SessionTreeStore, projectId: string): Promise<void> {
  try {
    const found = (await store.list(sessionTreeProjectPrefix(projectId))).sort((a, b) => b.at - a.at);
    const changes = found.filter(({ key }) => key.includes('-from-'));
    const whole = found.filter(({ key }) => !key.includes('-from-'));
    const stale = [...changes.slice(KEEP_CHANGES * 2), ...whole.slice(KEEP_WHOLE * 2)].map(({ key }) => key);
    if (stale.length) await store.remove(stale);
  } catch (error) {
    logger.warn('[session-tree] could not prune stored trees', { project_id: projectId, error: errorMessage(error) });
  }
}

// ─── the two answers ─────────────────────────────────────────────────────────

/** The view key of a session with no usable agent: it reads no file. */
const NO_VIEW_KEY = createHash('sha256').update('no view').digest('hex');

interface Asked {
  project: TreeProject;
  session: TreeSession;
  store?: SessionTreeStore;
}

/** The version and view a session's tree is made of; null: this session has no tree (the flag is off, no view mode, My Kortix). */
async function resolve({ project, session }: Asked): Promise<{ head: string; view: ConfigView | null } | null> {
  if (!(await configOneTreeFlag(project))) return null;
  const head = await viewVersion(project);
  if (!head) return null;
  const own = await sessionViewAt(project, session, head);
  if (own === 'mykortix') return null;
  return { head, view: own === 'none' ? null : own.view };
}

/**
 * The tree of the session at the head: nothing new, the changes since the
 * version the box holds, or the whole tree. Null: no tree for this session.
 * Throws {@link SessionTreeTooLargeError} and {@link SessionTreeBuildingError}.
 */
export async function sessionTree(asked: Asked, request: SessionTreeRequest, archiveUrl: (query: string) => string): Promise<SessionTreeAnswer | null> {
  const found = await resolve(asked);
  if (!found) return null;
  const { head, view } = found;
  const { project } = asked;
  const url = (version: string, since?: string) => archiveUrl(new URLSearchParams({ version, view: view?.key ?? NO_VIEW_KEY, ...(since ? { since } : {}) }).toString());
  if (!view) {
    if (request.view === NO_VIEW_KEY) return { status: 'current', version: head, view: NO_VIEW_KEY };
    return { status: 'full', version: head, view: NO_VIEW_KEY, complete: true, files: [], archive: url(head) };
  }
  const store = asked.store ?? getSessionTreeStore();
  const held = request.since && VOLUME_VERSION_ID.test(request.since) ? request.since : null;
  const since = request.view === view.key ? held : null;
  if (since === head) return { status: 'current', version: head, view: view.key };
  return withinAnswer(
    (async (): Promise<SessionTreeAnswer> => {
      const step = since ? await ensureChanges(store, project, view, since, head) : null;
      if (since && step) return { status: 'changes', since, version: head, view: view.key, complete: true, files: step.files, removed: step.removed, archive: url(head, since) };
      const whole = (version: string, manifest: Manifest): SessionTreeAnswer => ({ status: 'full', version, view: view.key, complete: version === head, files: manifest.files, archive: url(version) });
      const atHead = await storedManifest(store, wholeKey(project, view, head));
      if (atHead) return whole(head, atHead);
      const near = view.closed ? null : await newestStored(store, project, view, head);
      if (near && (!held || near >= held) && (await ensureChanges(store, project, view, near, head))) {
        const manifest = await storedManifest(store, wholeKey(project, view, near));
        if (manifest) return whole(near, manifest);
      }
      return whole(head, await ensureWhole(store, project, view, head));
    })(),
  );
}

/**
 * The bytes an answer's `archive` names, for the same session: a signed URL
 * or the archive. `moved`: the view of now is another one, or the tree is
 * neither stored nor of the head; the box asks for the tree again. Null: no
 * tree for this session.
 */
export async function sessionTreeArchive(asked: Asked, query: { version: string; view: string; since: string | null }, publicTarget: (signed: string) => string | null, ttlSeconds: number): Promise<{ redirect: string } | { archive: Uint8Array } | 'moved' | null> {
  if (!VOLUME_VERSION_ID.test(query.version) || (query.since !== null && !VOLUME_VERSION_ID.test(query.since))) return 'moved';
  const found = await resolve(asked);
  if (!found) return null;
  const { head, view } = found;
  const { project } = asked;
  if (!view || view.key !== query.view) return 'moved';
  const store = asked.store ?? getSessionTreeStore();
  const key = query.since ? changesKey(project, view, query.since, query.version) : wholeKey(project, view, query.version);
  try {
    const signed = await store.downloadUrl(`${key}.tar.gz`, ttlSeconds);
    const redirect = signed && publicTarget(signed);
    if (redirect) return { redirect };
    const stored = signed ? await store.read(`${key}.tar.gz`, SESSION_TREE_MAX_ARCHIVE_BYTES) : null;
    if (stored) return { archive: stored };
  } catch (error) {
    logger.warn('[session-tree] the store did not serve a tree; building it again', { key, error: errorMessage(error) });
  }
  if (query.version !== head) return 'moved';
  if (!query.since) return { archive: (await buildWhole(project, view, head)).archive };
  const step = view.closed ? null : await selectChanges(project, query.since, head, view.readable);
  return step ? { archive: (await changeSlots.run(() => pack(project, head, step.selected, step.removed))).archive } : 'moved';
}
