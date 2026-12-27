import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import { featureFlagDef, resolveFeatureFlag } from '../../feature-flags/registry';
import type { ConfigStoreProject } from './git';

/**
 * Whether the `config_one_tree` flag is on for `project` (One Tree Plan P1):
 * every repository path but `memory/` is on the config volume
 * (`ConfigPathRules.oneTree`). It requires `path_access`, which requires
 * `config_volume`. The same cost as `configVolumeFlag` (index.ts).
 */
export async function configOneTreeFlag(project: ConfigStoreProject): Promise<boolean> {
  if ('metadata' in project) return resolveFeatureFlag(project.metadata, 'config_one_tree');
  if (!featureFlagDef('config_one_tree').available()) return false;
  return projectFeatureFlagEnabled(project.projectId, 'config_one_tree');
}
