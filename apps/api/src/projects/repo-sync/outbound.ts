/**
 * Kortix changes as commits on the default branch: one per config version,
 * one for the `/Project` files, and one that settles the files both sides
 * changed. Nothing is pushed here.
 *
 * A Kortix copy that loses a conflict is committed before the winner, so it
 * stays in the repository's history.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { DriveStorageError } from '../../drives/volumes';
import { isExportablePath, buildExportCommit, CONFIG_VERSION_TRAILER, entriesAt, type ExportFile, type ExportTarget } from '../config-git-export/writer';
import { exportMessage, versionAuthor } from '../config-git-export/export';
import { gitAuthorName, manifestTextValidator } from '../config-source/git';
import { readConfigFileBytes, type ConfigVolume } from '../config-volume';
import { versionRecords } from '../config-volume/paths';
import { RepoFileNotFoundError } from '../git/files';
import { configVersionsAfter } from './config-side';
import type { Blobs, Landing } from './git';
import { blobOid, type Copy, foldersAbove, sameCopy } from './plan';
import { addsSecret } from './send-check';
import type { HoldReason, SyncItem } from './snapshot';

/** A path the pass changes on at least one side. */
export interface Change {
  item: SyncItem;
  /** What both sides hold after the pass; null: no file. */
  final: Copy | null;
  /** The bytes of `final` when git does not hold them yet. */
  bytes: Uint8Array<ArrayBuffer> | null;
  conflict: { winner: 'github' | 'kortix'; reason: 'newer' | 'edit_kept' | 'invalid' } | null;
  /** Both sides changed the file: Kortix's copy is committed even when it loses. */
  keepsCopy: boolean;
}

export const changesGit = (change: Change): boolean => !sameCopy(change.final, change.item.git) || change.keepsCopy;
export const changesKortix = (change: Change): boolean => !sameCopy(change.final, change.item.kortix);

/**
 * What GitHub Actions runs with the repository's own credentials: changed in
 * the repository alone. GitHub also refuses a whole push that holds a
 * workflow, since the Kortix GitHub App may not write one.
 */
const ACTIONS_FOLDERS = ['.github/workflows/', '.github/actions/'];
export const runsInActions = (path: string): boolean => ACTIONS_FOLDERS.some((folder) => path.startsWith(folder));

/** Why Kortix's copy of a file may not go to the repository; null when it may. */
export async function sendRefusal(blobs: Blobs, change: Change): Promise<HoldReason | null> {
  const { item } = change;
  if (runsInActions(item.path)) return 'workflow';
  if (item.link) return 'symlink';
  if (!isExportablePath(item.path)) return 'path_rejected';
  // A config file passed the secret check when it was saved, or a person who checked the finding saved it anyway (`allow_secrets`).
  // One tree: that holds for runtime config; the rest of the tree may have come from `/Project`, unchecked.
  if ((item.side !== 'folder' && !item.tree) || !item.bytes) return null;
  return (await addsSecret(item.path, item.git ? await blobs.read(item.git.oid) : null, item.bytes)) ? 'secret' : null;
}

/** An outbound manifest that names `config_validator`: the repository's own review owns the config then. */
export function declaresValidator(change: Change, manifestPath: string | null): boolean {
  const names = new Set([manifestPath ?? 'kortix.yaml', 'kortix.yaml', 'kortix.yml']);
  const bytes = change.bytes ?? change.item.bytes;
  return names.has(change.item.path) && !!bytes && manifestTextValidator(new TextDecoder().decode(bytes)) !== null;
}

export interface BuiltCommits {
  /** The newest commit; null when there is nothing to push. */
  head: string | null;
  /** The commit that holds Kortix's copies of `/Project` files; null without one. */
  folderCommit: string | null;
  /** Paths git did not take (a file where the branch holds a folder, or the reverse). */
  refused: Set<string>;
}

interface CommitMeta {
  author: string;
  at: string;
  message: string;
}

export async function buildCommits(input: {
  projectId: string;
  target: ExportTarget;
  blobs: Blobs;
  cv: ConfigVolume;
  /** The version git holds already; null when none is on record. */
  from: string | null;
  head: string;
  changes: readonly Change[];
  now: Date;
}): Promise<BuiltCommits> {
  const { projectId, target, blobs, cv, from, head, changes, now } = input;
  const onBranch = new Map(changes.map((change) => [change.item.path, change.item.git]));
  let parent = target.tip!;

  const commit = async (files: ReadonlyArray<{ path: string; bytes: Uint8Array | null; mode: Copy['mode'] }>, meta: CommitMeta): Promise<boolean> => {
    const writes: ExportFile[] = [];
    const deletes: string[] = [];
    for (const { path, bytes, mode } of files) {
      const copy = bytes ? { oid: blobOid(bytes), mode } : null;
      if (sameCopy(copy, onBranch.get(path) ?? null)) continue;
      if (bytes) writes.push({ path, bytes, mode });
      else deletes.push(path);
      onBranch.set(path, copy);
    }
    if (!writes.length && !deletes.length) return false;
    const built = await buildExportCommit(target, parent, { writes, deletes, held: new Set(deletes), authorName: gitAuthorName(meta.author), authoredAt: meta.at, message: meta.message });
    parent = built.sha;
    return true;
  };
  const own = (change: Change) => ({ path: change.item.path, bytes: change.item.kortix ? change.item.bytes : null, mode: change.item.kortix?.mode ?? ('100644' as const) });

  // The config: one commit per version, so the branch's history reads like the config's own.
  const config = changes.filter((change) => change.item.side === 'config');
  if (config.length) {
    const versions = (await configVersionsAfter(cv, from, head)) ?? [];
    const records = await versionRecords(projectId, versions.map((v) => v.commit.id));
    // A version names each file it wrote; of a folder it removed, maybe the folder alone.
    const touched = versions.map((version) => new Set(version.paths));
    const touches = (i: number, path: string) => touched[i]!.has(path) || foldersAbove(path).some((folder) => touched[i]!.has(folder));
    for (const [i, version] of versions.entries()) {
      const files = [];
      for (const change of config) {
        const { path } = change.item;
        if (!touches(i, path)) continue;
        const later = versions.some((_, j) => j > i && touches(j, path));
        const bytes = later ? await configBytesAt(cv, path, version.commit.id) : null;
        // The newest copy was checked ({@link sendRefusal}); an older one of a tree file was not.
        if (bytes && change.item.tree && (await addsSecret(path, null, new Uint8Array(bytes)))) continue;
        files.push(later ? { path, bytes, mode: change.item.kortix?.mode ?? ('100644' as const) } : own(change));
      }
      const record = records.get(version.commit.id);
      const author = versionAuthor(version.commit, record);
      await commit(files, { author: author.label, at: version.commit.created_at, message: exportMessage(version.commit.id, author, record?.message ?? version.commit.message ?? '') });
    }
    // What no listed version names: a first sync, or more versions than one pass sends one by one.
    await commit(config.map(own), { author: 'Kortix', at: now.toISOString(), message: `Update the workspace configuration from Kortix\n\n${CONFIG_VERSION_TRAILER}: ${head}` });
  }

  const folder = changes.filter((change) => change.item.side === 'folder');
  const sent = await commit(folder.map(own), { author: 'Kortix', at: now.toISOString(), message: folderMessage(folder) });
  const folderCommit = sent ? parent : null;

  const settled = changes.filter((change) => !sameCopy(onBranch.get(change.item.path) ?? null, change.final));
  const files = [];
  for (const change of settled) {
    files.push({
      path: change.item.path,
      bytes: change.final ? (change.bytes ?? (await blobs.read(change.final.oid))) : null,
      mode: change.final?.mode ?? ('100644' as const),
    });
  }
  await commit(files, { author: 'Kortix', at: now.toISOString(), message: `Settle ${fileCount(settled.length)} changed in GitHub and in Kortix\n\n${listed(settled)}` });

  if (parent === target.tip) return { head: null, folderCommit: null, refused: new Set() };
  const entries = await entriesAt(target, parent, changes.map((change) => change.item.path));
  const refused = new Set<string>();
  for (const { item, final } of changes) {
    const entry = entries.get(item.path);
    const there = entry?.type === 'blob' ? { oid: entry.sha, mode: entry.mode as Copy['mode'] } : null;
    if (!sameCopy(there, final)) refused.add(item.path);
  }
  return { head: parent, folderCommit, refused };
}

async function configBytesAt(cv: ConfigVolume, path: string, at: string): Promise<Uint8Array | null> {
  try {
    return await readConfigFileBytes(cv, path, { at });
  } catch (err) {
    // No file there at that version: gone, or a folder where the file is now.
    if (err instanceof RepoFileNotFoundError || (err instanceof DriveStorageError && (err.code === 'not_a_file' || err.code === 'not_a_directory'))) return null;
    throw err;
  }
}

const fileCount = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
const LISTED = 50;

function listed(changes: readonly Change[]): string {
  const paths = changes.map(({ item }) => item.path).sort();
  return [...paths.slice(0, LISTED), ...(paths.length > LISTED ? [`and ${paths.length - LISTED} more`] : [])].join('\n');
}

function folderMessage(changes: readonly Change[]): string {
  const [only] = changes;
  if (changes.length === 1 && only) return `${only.item.kortix ? 'Update' : 'Delete'} ${only.item.path}`;
  return `Update ${fileCount(changes.length)} from Kortix\n\n${listed(changes)}`;
}

/** The author and message of the version that brings these files in, and the files whose own commit says something else. */
export function attribution(
  files: ReadonlyArray<{ path: string; landing: Landing | null }>,
  authors: ReadonlyMap<string, ConfigAuthor>,
  fallback: ConfigAuthor,
): { author: ConfigAuthor; message: string; parts: Array<{ author: ConfigAuthor; message: string; paths: string[] }> } {
  const commits = new Map<string | null, { author: ConfigAuthor; message: string; subject: string; paths: string[] }>();
  for (const { path, landing } of files) {
    const known = commits.get(landing?.sha ?? null);
    if (known) known.paths.push(path);
    else {
      const subject = landing?.subject || 'Changes from GitHub';
      commits.set(landing?.sha ?? null, {
        author: (landing && authors.get(landing.sha)) ?? fallback,
        message: landing ? `${subject} (${landing.sha.slice(0, 7)})` : subject,
        subject,
        paths: [path],
      });
    }
  }
  const all = [...commits.values()];
  const first = all[0]!;
  if (all.length === 1) return { author: first.author, message: first.message, parts: [] };
  const same = all.every((c) => c.author.kind === first.author.kind && c.author.id === first.author.id);
  return { author: same ? first.author : fallback, message: `${all.length} changes from GitHub: ${all.map((c) => c.subject).slice(0, 5).join('; ')}`, parts: all };
}
