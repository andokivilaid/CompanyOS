/**
 * The Drive operations memory uses, one object, so a unit test swaps in a
 * fake volume (`setVolumeOpsForTests`). The real one reads and writes the
 * project drive's Platinum volume and tells conflict scans about every write.
 */
import { assertDriveFilesFit, forgetDriveUsage } from '../drives/limits';
import { noteDriveWrite } from '../drives/conflicts';
import { logger } from '../lib/logger';
import { bareVersion } from '../drives/same-bytes-write';
import { type DriveRow, readDriveVolume, writeDriveVolume } from '../drives/service';
import {
  commitVolume,
  createVolumeFolder,
  DriveStorageError,
  driveStorageAvailable,
  isKortixInternalPath,
  listVolumeCommits,
  listVolumeFiles,
  readVolumeFile,
  removeVolumeFile,
  statVolumeFile,
  type VolumeCommit,
  type VolumeEntry,
  type VolumeFileStat,
  writeVolumeFile,
} from '../drives/volumes';

export interface FileRead {
  text: string;
  /** The version a conditional write names (`If-Match`). */
  etag: string | null;
}

/**
 * Each save is a page version: page history reads Drive commits, and a shared
 * volume commits on its own only every 10 minutes. The write already holds; a
 * failed commit only delays its version to the next automatic commit.
 */
async function commitSave(volume: Parameters<typeof commitVolume>[0]): Promise<void> {
  await commitVolume(volume).catch((error) => logger.warn('[memory] commit after save failed', { error: String(error) }));
}

/** The Drive operations memory uses, one object so a unit test swaps in a fake volume. */
export interface VolumeOps {
  /** Drive storage is configured. */
  available(): boolean;
  /** Every entry under `folder`, recursively; [] when the folder does not exist. */
  list(drive: DriveRow, folder: string): Promise<VolumeEntry[]>;
  /** The file (its first `headBytes` bytes when given), as of commit `at`; null when it does not exist. */
  read(drive: DriveRow, path: string, opts?: { at?: string; headBytes?: number }): Promise<FileRead | null>;
  stat(drive: DriveRow, path: string, at?: string): Promise<VolumeFileStat | null>;
  /**
   * `overwrite: false` on an existing file, or a stale `ifMatch`, throws a 409 `DriveStorageError`.
   * Returns the etag of this write, as storage answered it (a read afterwards could name a later one); null when storage names none.
   */
  write(drive: DriveRow, path: string, text: string, opts: { overwrite: boolean; ifMatch?: string }): Promise<string | null>;
  remove(drive: DriveRow, path: string): Promise<void>;
  /** A new empty folder: true when this call made it, false when something is at `path` already (of two calls at once, one gets true). */
  createFolder(drive: DriveRow, path: string): Promise<boolean>;
  /** The drive's newest commits, newest first. */
  commits(drive: DriveRow, limit: number): Promise<VolumeCommit[]>;
}

const missingAsNull = async <T>(run: () => Promise<T>): Promise<T | null> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DriveStorageError && error.status === 404) return null;
    throw error;
  }
};

const driveOps: VolumeOps = {
  available: driveStorageAvailable,
  list: async (drive, folder) =>
    ((await missingAsNull(() => readDriveVolume(drive, (volume) => listVolumeFiles(volume, folder, true), () => []))) ?? []).filter(
      (e) => !isKortixInternalPath(e.path),
    ),
  read: (drive, path, opts) =>
    missingAsNull(() =>
      readDriveVolume(
        drive,
        async (volume) => {
          const res = await readVolumeFile(volume, path, opts?.headBytes ? `bytes=0-${opts.headBytes - 1}` : undefined, opts?.at);
          // 416: a range past the end of an empty file.
          const text = res.status === 416 ? '' : await res.text();
          return { text, etag: res.headers.get('etag') };
        },
        () => null,
      ),
    ),
  stat: (drive, path, at) => missingAsNull(() => readDriveVolume(drive, (volume) => statVolumeFile(volume, path, at), () => null)),
  write: async (drive, path, text, opts) => {
    const bytes = new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
    // The project's Files limits hold for Memory as for any upload (drives/limits.ts).
    await assertDriveFilesFit(drive, [{ path, bytes: bytes.byteLength }], { overwrite: opts.overwrite });
    const { version } = await writeDriveVolume(drive, async (volume) => {
      const written = await writeVolumeFile(volume, path, bytes, opts);
      await commitSave(volume);
      return written;
    });
    noteDriveWrite(drive.driveId);
    forgetDriveUsage(drive.platinumVolumeName);
    return version ? `"${bareVersion(version)}"` : null;
  },
  remove: async (drive, path) => {
    await writeDriveVolume(drive, async (volume) => {
      await removeVolumeFile(volume, path, false);
      await commitSave(volume);
    });
    noteDriveWrite(drive.driveId);
  },
  createFolder: async (drive, path) => {
    const made = await writeDriveVolume(drive, async (volume) => {
      const created = await createVolumeFolder(volume, path);
      if (created) await commitSave(volume);
      return created;
    });
    if (made) noteDriveWrite(drive.driveId);
    return made;
  },
  commits: (drive, limit) => readDriveVolume(drive, (volume) => listVolumeCommits(volume, limit), () => []),
};

let ops: VolumeOps = driveOps;
export const volumeOps = (): VolumeOps => ops;
/** Swap the storage for a test; `null` restores Drive. */
export function setVolumeOpsForTests(next: VolumeOps | null): void {
  ops = next ?? driveOps;
}
