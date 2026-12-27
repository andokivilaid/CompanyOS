/**
 * What a switch to one tree (projects/one-tree) leaves for the one-way
 * export. A switch that was taken back left two versions behind: one that
 * added the files of `/Project`, and one that removed them. Many of those
 * files are the repository's own, so the export sends neither version,
 * whether a later switch succeeded or not. The move of a switch that counted
 * is sent. A file another version wrote too is that version's.
 *
 * Which version is which is on record in the path index: storage keeps no
 * author and no message. Until a switch is decided, its version is not on
 * record as either, and the export stops before it.
 */
import { eq, sql } from 'drizzle-orm';
import type { VolumeCommit } from '../../drives/volumes';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import { type ConfigPathChange, versionRecords } from '../config-volume/paths';
import { unfinishedSwitch } from '../one-tree/intent';
import { MOVE_AUTHOR, MOVE_MESSAGE, MOVE_NOT_KEPT_MESSAGE, MOVE_UNDONE_MESSAGE } from '../one-tree/names';

const UNDONE_MESSAGES: readonly string[] = [MOVE_NOT_KEPT_MESSAGE, MOVE_UNDONE_MESSAGE];

/** The messages of the versions that wrote no config, for a run that read `config_one_tree` as `oneTree`: with it off, no move is config. */
export const notConfigMessages = (oneTree: boolean): readonly string[] => (oneTree ? UNDONE_MESSAGES : [...UNDONE_MESSAGES, MOVE_MESSAGE]);

/** Whether `record` is a version of a switch that was taken back. */
export const isUndoneMove = (record: ConfigPathChange | undefined): boolean => record?.author.kind === MOVE_AUTHOR.kind && UNDONE_MESSAGES.includes(record.message);

type Records = Map<string, ConfigPathChange>;

/**
 * For a run that read the flag as off: the records of `commits`, and the
 * first of them (by index) that may be the version of a switch the run knows
 * nothing about, because it started after the run did. -1: none. Only a
 * version nobody signed yet, or a move, makes this ask the database.
 */
export async function undecidedMove(projectId: string, commits: readonly VolumeCommit[], records: Records): Promise<{ at: number; records: Records }> {
  const at = commits.findIndex(({ id }) => !records.get(id)?.message || records.get(id)!.message === MOVE_MESSAGE);
  if (at < 0) return { at, records };
  const [now] = await db
    .select({ metadata: projectsView.metadata, unfinished: sql<boolean>`${unfinishedSwitch(projectsView.projectId)}` })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  if (!now || now.unfinished || resolveFeatureFlag(now.metadata, 'config_one_tree')) return { at, records };
  // No switch is under way: one that ended since the records were read signed its versions before it ended.
  return { at: -1, records: await versionRecords(projectId, commits.map(({ id }) => id)) };
}
