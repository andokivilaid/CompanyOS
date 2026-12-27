/**
 * Both sides of GitHub sync at one moment: the default branch's newest commit,
 * the config volume at one version and the `/Project` folder (with one tree,
 * `/Memory`: only `memory/` is a folder path then), as one list of
 * paths, each with its three copies (plan.ts).
 *
 * Which side a repository path belongs to is the rule of the two imports: the
 * files a config reader needs go to the config volume, everything else to
 * `/Project`. A path the volume holds stays config.
 */
import { and, desc, eq } from 'drizzle-orm';
import { configVersionPaths } from '@kortix/db';
import type { DriveRow } from '../../drives/service';
import { db } from '../../shared/db';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { templateDockerfilePaths } from '../../snapshots/templates';
import { type ExportTarget, isExportablePath } from '../config-git-export/writer';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { ConfigImportRefusedError, gitConfigImportReader } from '../config-source';
import { isConfigPath, isContentPath, isRuntimeConfigPath } from '../config-source/config-paths';
import { type ConfigVolume, readConfigFileBytes } from '../config-volume';
import { CONFIG_IMPORT_AUTHOR } from '../config-volume/import';
import { commitPaths } from '../config-volume/project-folder-import';
import { RepoFileNotFoundError } from '../git/files';
import { servedConfigWriteRule } from '../lib/config-volume-head';
import type { withProjectGitAuth } from '../lib/git';
import { configChangedBetween, configFilesAt } from './config-side';
import { RepoSyncError } from './errors';
import { type FolderFile, type FolderListing, readFolderFile, stampExecutable } from './folder-side';
import { type Blobs, isAncestor } from './git';
import { blobOid, type Copy, folderPathOf, ignoredBy, repositoryPath, sameCopy, type SyncSide } from './plan';
import type { FileRecord, SyncLink } from './store';

export type AuthedProject = Awaited<ReturnType<typeof withProjectGitAuth>>;

/** The largest `/Project` file the sync sends to the repository; GitHub refuses a file over 100 MB. */
export const SEND_FILE_MAX_BYTES = 50 * 1024 * 1024;
/** The bytes of changed Kortix files one pass keeps in memory: what is past it goes with the next pass. */
const CHANGED_MAX_BYTES = 256 * 1024 * 1024;
const READ_CONCURRENCY = 8;
/** Files read between two lease renewals. */
const READ_CHUNK = 400;

/** One path both sides may hold. */
export interface SyncItem {
  path: string;
  side: SyncSide;
  /** One tree: a path of the config volume that is not runtime config. */
  tree: boolean;
  /** Where the file is in `/Project` (one tree: `/Memory`); null for a config path. */
  drivePath: string | null;
  base: Copy | null;
  git: Copy | null;
  kortix: Copy | null;
  /** The bytes of `kortix`, kept when it differs from both other copies. */
  bytes: Uint8Array<ArrayBuffer> | null;
  file: FolderFile | null;
  /** What each side holds now, as one string: a file left out is looked at again when it moves. */
  key: string;
  /** Kortix's copy was not read in this pass (too much changed at once). */
  unread: boolean;
  /** Git holds a symlink here: Kortix never replaces it. */
  link: boolean;
}

/** A path that is left out, and why. */
export interface HeldPath {
  path: string;
  side: SyncSide;
  reason: HoldReason;
  key: string;
}

export type HoldReason =
  | 'secret'
  | 'too_large'
  | 'workflow'
  | 'config_path'
  | 'no_repo_path'
  | 'symlink'
  | 'submodule'
  | 'path_rejected'
  | 'path_blocked'
  | 'storage_refused'
  | 'collision';

/**
 * Whether the record still leaves the file out as it is. A path something is
 * in the way of (`path_blocked`) can become free with no change to the file,
 * so every pass decides it again. So is `path_rejected` for a file GitHub
 * has: the check costs no write, and a pass before 2026-12-22 recorded it for
 * a storage that was only busy.
 */
export const staysOut = (hold: { reason: string; key: string }, item: Pick<SyncItem, 'git' | 'key'>): boolean =>
  hold.key === item.key && hold.reason !== 'path_blocked' && !(hold.reason === 'path_rejected' && item.git !== null);

export interface Snapshot {
  commit: string;
  head: string;
  items: SyncItem[];
  held: HeldPath[];
  /** Every path of the commit with a file, by its content: a file that moved still has its content here. */
  gitContents: Set<string>;
  kortixContents: Set<string>;
  /** The config volume's paths, for a file-or-folder clash. */
  configPaths: Set<string>;
  /** Every path of the commit, links and submodules included, for the same clash the other way. */
  gitPaths: Set<string>;
  /** The folder side's listing. */
  folder: FolderListing;
  /** Why the commit's config cannot be used as it is (a manifest that does not read, agents that do not compile). */
  tipRefusal: ConfigImportRefusedError | null;
  /** The commit and version the config was equal at last, when the sync has none on record. */
  hint: ConfigHint | null;
  /** The `/Project` files that became config: their copies go once the volume holds them. */
  leftovers: FolderFile[];
  /** Kortix's own files that the repository's `.gitignore` keeps out: they stay in Kortix alone. */
  ignored: string[];
}

export interface ConfigHint {
  commit: string;
  version: string;
}

const modeOf = (executable: boolean): Copy['mode'] => (executable ? '100755' : '100644');
const copyKey = (copy: Copy | null): string => (copy ? `${copy.mode}:${copy.oid}` : '-');

// ─── The config files of a commit ───────────────────────────────────────────

type Tip = { files: Map<string, Copy & { link: boolean }>; refusal: null } | { files: null; refusal: ConfigImportRefusedError };

// replica-local: the config files of a commit never change; a miss reads git again.
const tips = new Map<string, Tip>();
const TIPS_KEPT = 16;
/** The refusals another try can change. */
const RETRIED = new Set(['config_import_busy', 'config_import_fetch_failed']);

/** The files a config reader needs at `commit`, as the config import picks them; its refusal when the commit's config cannot be read. */
async function tipAt(project: AuthedProject, commit: string): Promise<Tip> {
  const key = `${project.projectId}:${commit}`;
  const known = tips.get(key);
  if (known) return known;
  let tip: Tip;
  try {
    const read = await gitConfigImportReader(project, { at: commit, templateDockerfiles: await templateDockerfilePaths(project.projectId) }).tip();
    tip = { files: new Map(read.files.map((f) => [f.path, { oid: f.oid, mode: modeOf(f.mode === 0o755), link: f.link }])), refusal: null };
  } catch (err) {
    if (!(err instanceof ConfigImportRefusedError)) throw err;
    if (RETRIED.has(err.code)) throw new RepoSyncError('repository_unavailable', 'Reading the repository files did not finish; the sync tries again.', [], { cause: err });
    tip = { files: null, refusal: err };
  }
  tips.set(key, tip);
  if (tips.size > TIPS_KEPT) tips.delete(tips.keys().next().value!);
  return tip;
}

// ─── The last common state, when none is on record ──────────────────────────

const IMPORT_MESSAGE = /^Import from git ([0-9a-f]{40})\b/;

/**
 * Where git and the config volume were equal last: the newest export commit
 * on the branch, or the newest import, whichever the history holds later.
 */
async function configHint(projectId: string, target: ExportTarget, commit: string): Promise<ConfigHint | null> {
  const exported = target.exported ? { commit: target.exported.commit, version: target.exported.versionId } : null;
  const [row] = await db
    .select({ version: configVersionPaths.versionId, message: configVersionPaths.message })
    .from(configVersionPaths)
    .where(and(eq(configVersionPaths.projectId, projectId), eq(configVersionPaths.authorKind, CONFIG_IMPORT_AUTHOR.kind), eq(configVersionPaths.authorId, CONFIG_IMPORT_AUTHOR.id!)))
    .orderBy(desc(configVersionPaths.createdAt))
    .limit(1);
  const sha = row ? IMPORT_MESSAGE.exec(row.message)?.[1] : undefined;
  const imported = row && sha && (await isAncestor(target.repoPath, sha, commit)) ? { commit: sha, version: row.version } : null;
  if (!exported || !imported) return exported ?? imported;
  return (await isAncestor(target.repoPath, exported.commit, imported.commit)) ? imported : exported;
}

/** The commit the project folder import copied, when the branch still holds it. */
async function folderHint(project: AuthedProject, repoPath: string, commit: string): Promise<string | null> {
  const made = (project.metadata as { project_folder?: { git_sha?: unknown } } | null)?.project_folder?.git_sha;
  return typeof made === 'string' && /^[0-9a-f]{40}$/.test(made) && (await isAncestor(repoPath, made, commit)) ? made : null;
}

async function copiesAt(repoPath: string, commit: string | null): Promise<Map<string, Copy>> {
  const out = new Map<string, Copy>();
  if (commit) for (const entry of await commitPaths(repoPath, commit)) if (entry.mode === '100644' || entry.mode === '100755') out.set(entry.path, { oid: entry.oid, mode: entry.mode });
  return out;
}

// ─── The snapshot ───────────────────────────────────────────────────────────

export interface SnapshotInput {
  project: AuthedProject;
  link: SyncLink;
  target: ExportTarget;
  blobs: Blobs;
  cv: ConfigVolume;
  head: string;
  drive: DriveRow | null;
  folder: FolderListing;
  records: Map<string, FileRecord>;
  /** Called between reads: keeps the lease, and stops the pass when it is gone. */
  alive(): Promise<void>;
  /** Files found equal on both sides, recorded at once: a first pass that stops goes on from here. */
  agreed(records: FileRecord[]): Promise<void>;
}

export async function takeSnapshot(input: SnapshotInput): Promise<Snapshot> {
  const { project, link, target, cv, head, folder, records } = input;
  const { repoPath } = target;
  const commit = target.tip!;
  const first = link.commitSha === null;

  const tree = new Map((await commitPaths(repoPath, commit)).map((entry) => [entry.path, entry]));
  const config = await configFilesAt(cv, head);
  const rule = await servedConfigWriteRule(project);
  const oneTree = resolveFeatureFlag(project.metadata, 'config_one_tree');
  const rules = { ...(rule?.rules ?? { manifestPath: project.manifestPath }), ...(oneTree ? { oneTree } : {}) };
  const named = (path: string) => isConfigPath(path, rules);

  // The config files of the commit are read only when git changed something they depend on.
  const recordedConfig = (path: string) => config.has(path) || records.get(path)?.side === 'config' || named(path);
  let readTip = first;
  for (const [path, entry] of tree) {
    if (readTip) break;
    const record = records.get(path);
    readTip = !record || (record.copy?.oid !== entry.oid && entry.mode !== '120000' && entry.mode !== '160000' && recordedConfig(path));
  }
  readTip ||= [...records.values()].some((r) => r.copy && r.side === 'config' && !tree.has(r.path));
  const tip = readTip ? await tipAt(project, commit) : null;

  const sideOf = (path: string): SyncSide => {
    if (isContentPath(path, rules)) return 'folder';
    // One tree: every other path is on the config volume, a file it cannot hold included (that one is held, never sent to the folder).
    if (oneTree || config.has(path)) return 'config';
    if (tip?.files) return tip.files.has(path) ? 'config' : 'folder';
    return records.get(path)?.side ?? (named(path) ? 'config' : 'folder');
  };

  // Looked for once: the pass records what it found before it writes, and the commits it pushes must never count as a hint.
  const unhinted = link.seenCommitSha === null;
  const hint = unhinted ? await configHint(project.projectId, target, commit) : null;
  const hintConfig = hint ? await configFilesAt(cv, hint.version).catch(() => new Map<string, boolean | null>()) : null;
  const hintTree = await copiesAt(repoPath, hint?.commit ?? null);
  const folderTree = await copiesAt(repoPath, unhinted ? await folderHint(project, repoPath, commit) : null);

  const held: HeldPath[] = [];
  const leftovers: FolderFile[] = [];
  const items = new Map<string, SyncItem>();
  const placed = new Set<string>();
  const item = (path: string, side: SyncSide, git: Copy | null, link = false): SyncItem => {
    const record = records.get(path);
    const drivePath = side === 'folder' ? folderPathOf(path, { oneTree }) : null;
    const file = drivePath ? (folder.files.get(drivePath) ?? null) : null;
    if (file) placed.add(file.drivePath);
    const before = record?.side === side ? record.copy : null;
    const guess = side === 'config' ? (hintConfig?.has(path) ? hintTree.get(path) : null) : file ? folderTree.get(path) : null;
    const made: SyncItem = { path, side, tree: oneTree && side === 'config' && !isRuntimeConfigPath(path, rules), drivePath, base: before ?? guess ?? null, git, kortix: null, bytes: null, file, key: '', unread: false, link };
    items.set(path, made);
    return made;
  };

  // Git's paths.
  for (const [path, entry] of tree) {
    const side = sideOf(path);
    const hold = (reason: HoldReason) => {
      held.push({ path, side, reason, key: `${entry.mode}:${entry.oid}` });
      if (side === 'folder') placed.add(folderPathOf(path, { oneTree }));
    };
    if (entry.mode === '160000') hold('submodule');
    else if (entry.mode === '120000') {
      const target = side === 'config' ? (tip?.files?.get(path) ?? records.get(path)?.copy ?? null) : null;
      if (target) item(path, side, { oid: target.oid, mode: target.mode }, true);
      else hold('symlink');
    } else if (side === 'folder' && repositoryPath(folderPathOf(path, { oneTree }), { oneTree }) !== path) hold('collision');
    else item(path, side, { oid: entry.oid, mode: entry.mode as Copy['mode'] });
    const record = records.get(path);
    const onDrive = !oneTree && side === 'config' && !isContentPath(path, rules) ? folder.files.get(folderPathOf(path, { oneTree })) : undefined;
    // The path became config: its `/Project` copy goes when nobody edited it.
    if (onDrive && record?.side === 'folder' && record.copy && record.stamp === onDrive.stamp) {
      leftovers.push(onDrive);
      placed.add(onDrive.drivePath);
    }
  }
  // Kortix's own paths.
  const treeOnly: string[] = [];
  for (const path of config.keys()) {
    if (tree.has(path) || (oneTree && isContentPath(path, rules))) continue;
    if (oneTree && !records.get(path)?.copy && !isRuntimeConfigPath(path, rules)) treeOnly.push(path);
    else item(path, 'config', null);
  }
  const own: Array<{ path: string; file: FolderFile }> = [];
  for (const file of folder.files.values()) {
    if (placed.has(file.drivePath)) continue;
    const path = repositoryPath(file.drivePath, { oneTree });
    if (path === null) held.push({ path: file.drivePath, side: 'folder', reason: 'no_repo_path', key: file.stamp });
    else if (oneTree ? false : tree.has(path) ? sideOf(path) === 'config' : config.has(path) || named(path)) held.push({ path: file.drivePath, side: 'folder', reason: 'config_path', key: file.stamp });
    else if (!isExportablePath(path)) held.push({ path: file.drivePath, side: 'folder', reason: 'path_rejected', key: file.stamp });
    else own.push({ path, file });
  }
  // What the repository ignores stays in Kortix, unless the sync already keeps it in step.
  const untracked = own.filter(({ path }) => !records.get(path)?.copy);
  const ignored = untracked.length || treeOnly.length ? ignoredBy(await ignoreFiles(input, tree, oneTree ? config : null)) : () => false;
  const skipped = new Set(untracked.filter(({ path }) => ignored(path)).map(({ path }) => path));
  for (const { path } of own) if (!skipped.has(path)) item(path, 'folder', null);
  for (const path of treeOnly) if (ignored(path)) skipped.add(path);
    else item(path, 'config', null);
  // Paths only the record knows: gone on both sides, or deleted on one.
  for (const record of records.values()) if (record.copy && !items.has(record.path) && !record.path.startsWith('/') && !tree.has(record.path)) item(record.path, record.side, null);

  await readConfigCopies(input, config, items);
  await readFolderCopies(input, items, held);

  const gitContents = new Set<string>();
  const kortixContents = new Set<string>();
  for (const it of items.values()) {
    if (it.git) gitContents.add(it.git.oid);
    if (it.kortix) kortixContents.add(it.kortix.oid);
    it.key = `${copyKey(it.git)}|${it.side === 'folder' ? (it.file?.stamp ?? '-') : copyKey(it.kortix)}`;
  }
  return { commit, head, items: [...items.values()], held, gitContents, kortixContents, configPaths: new Set(config.keys()), gitPaths: new Set(tree.keys()), folder, tipRefusal: tip?.refusal ?? null, hint, leftovers, ignored: [...skipped].sort() };
}

/** The text of every `.gitignore`: Kortix's copy where it has one, else git's. */
async function ignoreFiles({ drive, folder, records, blobs, cv, head }: SnapshotInput, tree: ReadonlyMap<string, { oid: string; mode: string }>, volume: ReadonlyMap<string, unknown> | null): Promise<Map<string, string>> {
  const isIgnore = (path: string) => path === '.gitignore' || path.endsWith('/.gitignore');
  const decoder = new TextDecoder();
  const out = new Map<string, string>();
  const read = new Map<string, () => Promise<Uint8Array | null>>();
  for (const [path, entry] of tree) if (isIgnore(path) && entry.mode.startsWith('100')) read.set(path, () => blobs.read(entry.oid));
  for (const file of folder.files.values()) {
    if (!isIgnore(file.drivePath)) continue;
    const path = repositoryPath(file.drivePath, { oneTree: volume !== null });
    const record = path ? records.get(path) : undefined;
    if (path && !(record?.copy && record.stamp === file.stamp && tree.has(path))) read.set(path, () => readFolderFile(drive!, file));
  }
  for (const path of volume?.keys() ?? []) if (isIgnore(path)) read.set(path, () => readConfigFileBytes(cv, path, { at: head }));
  await mapWithConcurrency([...read], READ_CONCURRENCY, async ([path, load]) => {
    const bytes = await load();
    if (bytes) out.set(path, decoder.decode(bytes));
  });
  return out;
}

/** Kortix's copy of every config item: from the record while the volume did not change the file since, else read. */
async function readConfigCopies({ cv, head, link, records, alive }: SnapshotInput, config: ReadonlyMap<string, boolean | null>, items: ReadonlyMap<string, SyncItem>): Promise<void> {
  const changed = await configChangedBetween(cv, link.seenVersionId, head);
  const unread: SyncItem[] = [];
  for (const it of items.values()) {
    if (it.side !== 'config' || !config.has(it.path)) continue;
    const record = records.get(it.path);
    const executable = config.get(it.path) ?? null;
    if (changed && !changed.has(it.path) && record?.side === 'config' && record.copy && record.stamp === link.seenVersionId) {
      it.kortix = { oid: record.copy.oid, mode: executable === null ? record.copy.mode : modeOf(executable) };
    } else unread.push(it);
  }
  let kept = 0;
  const read = async (it: SyncItem) => {
    if (kept > CHANGED_MAX_BYTES) {
      it.unread = true;
      return;
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(await readConfigFileBytes(cv, it.path, { at: head }));
    } catch (err) {
      if (err instanceof RepoFileNotFoundError) return;
      throw err;
    }
    const executable = config.get(it.path) ?? null;
    it.kortix = { oid: blobOid(bytes), mode: executable === null ? (it.git?.mode ?? it.base?.mode ?? '100644') : modeOf(executable) };
    if (!sameCopy(it.kortix, it.git) && !sameCopy(it.kortix, it.base)) {
      it.bytes = bytes;
      kept += bytes.byteLength;
    }
  };
  // A whole tree is read once after the switch to one tree: the lease is kept meanwhile.
  for (let i = 0; i < unread.length; i += READ_CHUNK) {
    if (i) await alive();
    await mapWithConcurrency(unread.slice(i, i + READ_CHUNK), READ_CONCURRENCY, read);
  }
}

/** Kortix's copy of every `/Project` item: from the record while the file's stamp stands, else read. */
async function readFolderCopies({ drive, records, alive, agreed }: SnapshotInput, items: Map<string, SyncItem>, held: HeldPath[]): Promise<void> {
  const unread: SyncItem[] = [];
  for (const it of items.values()) {
    if (it.side !== 'folder' || !it.file) continue;
    const record = records.get(it.path);
    if (record?.side === 'folder' && record.copy && record.stamp === it.file.stamp) it.kortix = record.copy;
    else if (record?.hold && staysOut(record.hold, { git: it.git, key: `${copyKey(it.git)}|${it.file.stamp}` })) it.kortix = { oid: 'held', mode: '100644' };
    else if (it.file.size > SEND_FILE_MAX_BYTES) {
      held.push({ path: it.path, side: 'folder', reason: 'too_large', key: `${copyKey(it.git)}|${it.file.stamp}` });
      items.delete(it.path);
    } else unread.push(it);
  }
  let kept = 0;
  for (let i = 0; i < unread.length; i += READ_CHUNK) {
    if (i) await alive();
    const same: FileRecord[] = [];
    await mapWithConcurrency(unread.slice(i, i + READ_CHUNK), READ_CONCURRENCY, async (it) => {
      if (kept > CHANGED_MAX_BYTES) {
        it.unread = true;
        return;
      }
      const file = it.file!;
      const bytes = await readFolderFile(drive!, file);
      if (!bytes) {
        // Gone since the listing: the next pass sees whether it stays gone.
        it.unread = true;
        return;
      }
      const oid = blobOid(bytes);
      it.kortix = { oid, mode: folderMode(it, oid, records.get(it.path)?.stamp ?? null) };
      if (sameCopy(it.kortix, it.git)) same.push({ path: it.path, side: 'folder', copy: it.kortix, stamp: file.stamp, hold: null });
      else if (!sameCopy(it.kortix, it.base)) {
        it.bytes = bytes;
        kept += bytes.byteLength;
      }
    });
    await agreed(same);
  }
}

/**
 * The mode of a `/Project` file. Storage may not keep the executable bit, so
 * only a change of the bit it shows counts as a change of mode.
 */
function folderMode(it: SyncItem, oid: string, stamp: string | null): Copy['mode'] {
  const shown = it.file!.executable;
  const before = stampExecutable(stamp);
  if (it.base && (shown === null || before === shown)) return it.base.mode;
  if (it.git?.oid === oid && before === null && !shown) return it.git.mode;
  return modeOf(shown === true);
}
