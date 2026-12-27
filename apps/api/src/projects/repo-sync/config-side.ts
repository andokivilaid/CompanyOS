/** What GitHub sync reads from the config volume: its files at one version, and what changed since another. */
import { DriveStorageError, listVolumeCommits, volumeCommitChangedPaths, type VolumeCommit } from '../../drives/volumes';
import { configFileChanges, configTreePages, type ConfigVolume } from '../config-volume';

/** The versions one pass sends as commits of their own; more than this go as one commit. */
export const VERSIONS_PER_PASS = 20;

/** Every file of version `at`, with whether it is executable (null: the host does not say). */
export async function configFilesAt(cv: ConfigVolume, at: string): Promise<Map<string, boolean | null>> {
  const files = new Map<string, boolean | null>();
  for await (const page of configTreePages(cv, at)) for (const entry of page) files.set(entry.path, entry.mode === undefined ? null : (entry.mode & 0o111) !== 0);
  return files;
}

/** The files that differ between two versions; null when the volume cannot compare them, so the caller reads every file. */
export async function configChangedBetween(cv: ConfigVolume, from: string | null, to: string): Promise<Set<string> | null> {
  if (!from) return null;
  const changed = new Set<string>();
  if (from === to) return changed;
  try {
    for await (const change of configFileChanges(cv, from, to)) changed.add(change.path);
    return changed;
  } catch (err) {
    // A version the volume lost, or a difference past the diff reader's pages: every other failure is the store's.
    if (err instanceof DriveStorageError ? err.code === 'diff_too_large' : err instanceof Error && err.name === 'ConfigVersionInvalidError') return null;
    throw err;
  }
}

export interface ConfigVersionChange {
  commit: VolumeCommit;
  paths: string[];
}

/**
 * The versions after `from`, up to `to`, oldest first, each with the paths it
 * changed: what git gets as one commit per version. Null when there are more
 * than {@link VERSIONS_PER_PASS}, or the volume does not list `from`.
 */
export async function configVersionsAfter(cv: ConfigVolume, from: string | null, to: string): Promise<ConfigVersionChange[] | null> {
  if (!from) return null;
  // Versions newer than `to` may be there already: they wait for the next pass.
  const listed = await listVolumeCommits(cv.volume, VERSIONS_PER_PASS * 2);
  const start = listed.findIndex((commit) => commit.id === to);
  const end = listed.findIndex((commit) => commit.id === from);
  if (start < 0 || end < start || end - start > VERSIONS_PER_PASS) return null;
  const versions: ConfigVersionChange[] = [];
  for (const commit of listed.slice(start, end).reverse()) versions.push({ commit, paths: await volumeCommitChangedPaths(cv.volume, commit.id) });
  return versions;
}
