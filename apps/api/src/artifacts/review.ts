/**
 * Artifacts in Review: which version a review pins, what the review calls it,
 * and whether a reviewer sees it. Plain values in, no request.
 */
import { privateChannelFolderOf } from '../drives/folders';
import { readDriveVolume } from '../drives/service';
import { commitVolume, listVolumeCommits } from '../drives/volumes';
import { logger } from '../lib/logger';
import { onConfigVolume } from './moved';
import {
  ArtifactError,
  type ArtifactRow,
  type Viewer,
  artifactSight,
  canManage,
  driveOf,
  entryVersion,
  filesWrite,
  followsRepository,
  listFiles,
  sharedPath,
} from './service';

/**
 * The name of an artifact inside a review: `<folder>/<entry>`, or the entry of
 * a single-file artifact. The same for every version, so a note keeps its
 * place. Characters a review path refuses become `-`.
 */
export function reviewArtifactPath(row: Pick<ArtifactRow, 'root' | 'entry' | 'folder'>): string {
  const folder = row.folder ? (row.root.split('/').filter(Boolean).at(-1) ?? '') : '';
  return (folder ? `${folder}/${row.entry}` : row.entry).replace(/[\\:\x00-\x1f]/g, '-').trim();
}

const unavailable = () => new ArtifactError(409, 'Could not open this artifact version. Check the artifact and submit again.', 'version_not_found');

/**
 * The Files commit that holds the artifact as it is now, every file of its
 * folder included. `listVersions` names only the commits that saved the entry
 * file, so it misses an edited image or slide next to it. A shared volume
 * commits by itself only every few minutes: take one now.
 */
async function pinCurrent(row: ArtifactRow): Promise<string> {
  const drive = await driveOf(row);
  const pinned = await readDriveVolume(
    drive,
    async (volume) => {
      const saved = await commitVolume(volume).then(
        () => true,
        (error) => {
          logger.warn('[artifacts] no commit taken for a review; the newest one is compared with the files', {
            artifactId: row.artifactId,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        },
      );
      const [newest] = await listVolumeCommits(volume, 1);
      return newest ? { id: newest.id, saved } : null;
    },
    () => null,
  );
  if (!pinned) throw unavailable();
  if (!pinned.saved && !(await sameFiles(row, pinned.id))) {
    throw new ArtifactError(409, 'This artifact is still being saved. Submit it again in a moment.', 'version_not_ready');
  }
  return pinned.id;
}

async function sameFiles(row: ArtifactRow, commit: string): Promise<boolean> {
  const [now, then] = await Promise.all([listFiles(row), listFiles(row, commit).catch(() => null)]);
  const key = (files: { path: string; revision?: string }[]) => JSON.stringify(files.map((f) => [f.path, f.revision]));
  return !!then && now.length > 0 && key(now) === key(then);
}

/** The version a review pins: `version` when it opens, else the whole artifact as it is now. */
export async function pinArtifactVersion(row: ArtifactRow, version?: string): Promise<string> {
  if (onConfigVolume(row)) {
    throw new ArtifactError(409, 'This artifact is part of the workspace configuration and keeps no versions. Submit it as a repository file.', 'version_not_found');
  }
  const id = version ?? (await pinCurrent(row));
  if (!(await artifactVersionOpens(row, id))) throw unavailable();
  return id;
}

/** Whether the artifact's entry file exists at that version. */
export async function artifactVersionOpens(row: ArtifactRow, version: string): Promise<boolean> {
  return (await entryVersion(row, version)) !== null;
}

/**
 * Does the reviewer see the artifact: `shown`, or `share` when a view share by
 * `sharer` is all that is missing. Changes nothing. Throws 403 when no such
 * share may be made: the artifact is in a private channel the reviewer is not
 * in, its access follows the repository, or `sharer` may not share it (the
 * rule of the share dialog: its creator or a manager, with artifact write).
 */
export async function reviewerSight(row: ArtifactRow, reviewer: Viewer, sharer: Viewer): Promise<'shown' | 'share'> {
  const channel = privateChannelFolderOf(row.root, reviewer.allPrivateFolders);
  if (channel && !reviewer.privateFolders.has(channel)) {
    throw new ArtifactError(403, 'This artifact is in a private channel. Choose a reviewer who is a member of it.', 'private_channel');
  }
  if ((await artifactSight(row, reviewer)) === 'shown') return 'shown';
  const mayShare =
    row.visibility === 'private' &&
    !row.sharedWithUserIds.includes(reviewer.userId) &&
    sharer.artifactWrite !== false &&
    canManage(row, sharer) &&
    !(await followsRepository(row.projectId, sharedPath(row), sharer)) &&
    (!sharer.peopleGrants || (await filesWrite(row, sharer)));
  if (!mayShare) {
    throw new ArtifactError(403, 'The reviewer cannot open this artifact. Share it with them first, or choose another reviewer.', 'reviewer_cannot_view');
  }
  return 'share';
}
