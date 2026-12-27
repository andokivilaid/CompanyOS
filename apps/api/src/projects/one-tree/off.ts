/**
 * One tree does not go off again. The files that changed since the switch
 * are on the config volume and in `/Memory` only; with the flag off,
 * `/Project` would show the old ones, and every box would load the whole
 * repository as config.
 */
import { PROJECT_FOLDER_DIR, WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { OneTreeRefusedError } from './errors';

/** Throws when a write takes one tree away: of `config_one_tree`, or of a flag it needs. */
export function refuseOneTreeOff(before: unknown, after: unknown): void {
  if (!resolveFeatureFlag(before, 'config_one_tree') || resolveFeatureFlag(after, 'config_one_tree')) return;
  throw new OneTreeRefusedError(
    'one_tree_off_refused',
    `This workspace has one tree: its files are on the config volume and in ${WORKSPACE_MEMORY_FOLDER_DIR}, and ${PROJECT_FOLDER_DIR} is an old backup. Turning config_one_tree, or a flag it needs, off would bring the old files back. Fix the workspace forward, or restore an earlier config version. Nothing was changed.`,
  );
}
