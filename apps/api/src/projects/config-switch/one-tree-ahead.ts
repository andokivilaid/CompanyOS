/**
 * What `config_one_tree` would answer right after the switch of
 * `config_volume`, before either ran: the operator script takes a workspace
 * from git to one tree in two steps, and it starts the first only when
 * nothing stops the second.
 *
 * The decision is the move's own (one-tree/move.ts `decideMoves`), on the
 * files `/Project` and the config volume will hold. Two things are known
 * without the rows the first step stores: a member whose role says more than
 * IAM gives them is counted now, and no file of a first copy lies on the
 * level of another file, because every path that takes an agent's level is
 * config. A refusal only the second step can find (more access rows than one
 * switch writes, files that keep changing) leaves the workspace switched and
 * working, on `/Project`; the script runs again.
 */
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { findProjectDrive } from '../../drives/service';
import { FilesReservedNameError } from '../../drives/reserved-names';
import { templateDockerfilePaths } from '../../snapshots/templates';
import { boundedRefFiles } from '../config-source/bounded-ref-files';
import { type ConfigPathRules, configReferences } from '../config-source/config-paths';
import { type MemoryFile, memoryVersion } from '../config-source/memory';
import { nestedReadsOf } from '../config-source/nested-references';
import { type Placed, gitBlob } from '../config-volume/project-folder-import';
import type { ProjectRow } from '../lib/serializers';
import { narrowedMembers } from '../one-tree/audiences';
import { configTestOf } from '../one-tree/config-rule';
import { OneTreeRefusedError } from '../one-tree/errors';
import { decideMoves, memoryNameRefusal, memoryNames, refuseNoRoom } from '../one-tree/move';
import { type FolderFile, listProjectFolder, readFolderFile } from '../repo-sync/folder-side';
import type { FolderCopyPlan } from './folder';

export interface OneTreeAhead {
  /** Every reason the second step would refuse. */
  refusals: Error[];
  config: { files: number; bytes: number };
  memory: { files: number; bytes: number };
  left_out: Array<{ path: string; reason: string }>;
}

export interface OneTreeAheadInput {
  project: ProjectRow;
  /** The project's metadata after the first step. */
  after: Record<string, unknown>;
  /** The commit or the version the config comes from. */
  version: string;
  /** The config after the split. */
  config: readonly MemoryFile[];
  /** Null: `/Project` is whole already. */
  folder: FolderCopyPlan | null;
  acceptLeftOut: boolean;
}

export async function oneTreeAhead(input: OneTreeAheadInput): Promise<OneTreeAhead> {
  const { project, config, folder } = input;
  const refusals: Error[] = [];
  if (!resolveFeatureFlag(input.after, 'path_access')) {
    refusals.push(new OneTreeRefusedError('one_tree_not_ready', 'Drive-style access (path_access) is stored off for this workspace, and one tree needs it. Nothing was changed.'));
  }
  const drive = await findProjectDrive(project.projectId);
  const taken: FilesReservedNameError | null = await memoryNames(drive).then((names) => (names.length ? memoryNameRefusal(names) : null));
  if (taken) refusals.push(taken);

  const { reader } = memoryVersion(input.version, config, project.manifestPath ?? null);
  const manifest = await reader.readServedManifest();
  if (!manifest) return { refusals: [...refusals, new OneTreeRefusedError('one_tree_not_ready', 'The config of this workspace has no manifest, so the switch cannot tell config from other files. Nothing was changed.')], config: { files: 0, bytes: 0 }, memory: { files: 0, bytes: 0 }, left_out: [] };
  const references = configReferences(manifest.raw, manifest.imports?.files.map((file) => file.path) ?? []);
  const rules: ConfigPathRules = { manifestPath: project.manifestPath, references: { files: references.files, folders: [...references.folders] } };
  const isConfig = configTestOf(manifest, rules, await nestedReadsOf(manifest.raw, boundedRefFiles(reader)), await templateDockerfilePaths(project.projectId));

  const { files, links, placed } = folderAfter(folder, folder ? folder.listing : await listProjectFolder(drive));
  const byPath = new Map(config.map((file) => [file.path, file]));
  const decided = await decideMoves({
    files,
    links,
    held: new Map(config.map((file) => [file.path, { executable: (file.mode & 0o111) !== 0, size: file.bytes.byteLength }])),
    read: async (source) => {
      const file = placed.get(source.drivePath);
      return file ? new Uint8Array(await gitBlob(folder!.repoPath, file.oid, folder!.sizeOf(file))) : readFolderFile(drive!, source);
    },
    readHeld: async (path) => new Uint8Array(byPath.get(path)!.bytes),
    isConfig,
    // What an agent's release loads is config in git already: the import reads the release's own closure.
    loaded: async () => new Set(),
    acceptLeftOut: input.acceptLeftOut,
  });
  refusals.push(...decided.refusals);
  const memory = decided.moves.memory.map(({ source }) => source.size);
  const full = await refuseNoRoom(project.accountId, drive, [...[...placed.values()].map(folder?.sizeOf ?? (() => 0)), ...memory]);
  if (full && memory.length) refusals.push(full);
  const narrowed = await narrowedMembers(project);
  if (narrowed) {
    refusals.push(new OneTreeRefusedError('one_tree_access_changes', `The switch cannot keep everybody’s access as it is. ${narrowed} member(s) may do less in the project folder than their role says, which shares cannot express. Nothing was changed.`, { paths: [] }));
  }
  return {
    refusals,
    config: { files: decided.add.length, bytes: decided.add.reduce((n, file) => n + file.bytes.byteLength, 0) },
    memory: { files: memory.length, bytes: memory.reduce((n, size) => n + size, 0) },
    left_out: decided.moves.leftOut.map(({ drivePath, reason }) => ({ path: drivePath, reason })),
  };
}

/** `/Project` once `plan` was copied. */
function folderAfter(plan: FolderCopyPlan | null, listing: FolderCopyPlan['listing']): { files: FolderFile[]; links: string[]; placed: Map<string, Placed> } {
  const files = new Map(listing.files);
  const placed = new Map<string, Placed>();
  if (plan) {
    for (const file of plan.remove) files.delete(file.drivePath);
    for (const file of [...plan.absent, ...plan.replace.map((each) => each.file)]) {
      placed.set(file.drivePath, file);
      files.set(file.drivePath, { drivePath: file.drivePath, size: plan.sizeOf(file), mtime: 0, stamp: '', executable: file.mode === '100755', version: null });
    }
  }
  return { files: [...files.values()], links: listing.links, placed };
}
