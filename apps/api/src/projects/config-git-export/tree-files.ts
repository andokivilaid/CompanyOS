/**
 * One tree: the files of a version that stay out of the one-way export,
 * because `/Project` never sent them either: a file the repository ignores
 * and does not hold, a file that adds what looks like a secret, and what
 * GitHub Actions runs, written or deleted: that is changed in the repository
 * alone. Runtime config was checked when it was saved, and goes. The rules
 * are GitHub sync's (projects/repo-sync).
 */
import { isRuntimeConfigPath, type ConfigPathRules } from '../config-source/config-paths';
import { readConfigFileBytes, type ConfigVolume } from '../config-volume';
import { RepoFileNotFoundError } from '../git/files';
import { Blobs } from '../repo-sync/git';
import { foldersAbove, ignoredBy } from '../repo-sync/plan';
import { runsInActions } from '../repo-sync/outbound';
import { addsSecret } from '../repo-sync/send-check';
import { entriesAt, type ExportFile, type ExportTarget } from './writer';

export async function withoutPrivateFiles(input: {
  cv: ConfigVolume;
  at: string;
  target: ExportTarget;
  parent: string | null;
  writes: ExportFile[];
  deletes: string[];
  rules: ConfigPathRules;
  heldAt(): Promise<ReadonlySet<string>>;
  signal: AbortSignal;
}): Promise<{ writes: ExportFile[]; deletes: string[] }> {
  const { cv, at, target, parent, rules, signal } = input;
  const writes = input.writes.filter((file) => !runsInActions(file.path));
  const deletes = input.deletes.filter((path) => !runsInActions(path));
  const files = writes.filter((file) => !isRuntimeConfigPath(file.path, rules));
  if (!files.length) return { writes, deletes };
  const blobs = new Blobs(target.repoPath);
  const there = await entriesAt(target, parent, files.map((file) => file.path));
  const stays = new Set<string>();

  const untracked = files.filter((file) => !there.has(file.path)).map((file) => file.path);
  const ignored = untracked.length ? ignoredBy(await ignoreTexts()) : () => false;
  for (const path of untracked) if (ignored(path)) stays.add(path);
  for (const { path, bytes } of files) {
    if (stays.has(path)) continue;
    const entry = there.get(path);
    if (await addsSecret(path, entry?.type === 'blob' ? await blobs.read(entry.sha) : null, new Uint8Array(bytes))) stays.add(path);
  }
  return { writes: writes.filter((file) => !stays.has(file.path)), deletes };

  /** The `.gitignore` files above the untracked paths: the version's, else the branch's. */
  async function ignoreTexts(): Promise<Map<string, string>> {
    const names = [...new Set(['.gitignore', ...untracked.flatMap(foldersAbove).map((folder) => `${folder}/.gitignore`)])];
    const written = new Map(writes.map((file) => [file.path, file.bytes]));
    const held = await input.heldAt();
    const onBranch = await entriesAt(target, parent, names);
    const texts = new Map<string, string>();
    for (const name of names) {
      const entry = onBranch.get(name);
      const bytes = written.get(name) ?? (held.has(name) ? await ofVersion(name) : null) ?? (entry?.type === 'blob' ? await blobs.read(entry.sha) : null);
      if (bytes) texts.set(name, new TextDecoder().decode(bytes));
    }
    return texts;
  }

  async function ofVersion(path: string): Promise<Uint8Array | null> {
    try {
      return await readConfigFileBytes(cv, path, { at, signal });
    } catch (err) {
      if (err instanceof RepoFileNotFoundError) return null;
      throw err;
    }
  }
}
