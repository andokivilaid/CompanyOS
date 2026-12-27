import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR, WORKSPACE_MEMORY_FOLDER_DIR } from '@kortix/shared';
import { CONFIG_TREE_ROOT } from './folder-audience';

/**
 * Where a Drive path of the old project folder is once the workspace has one
 * tree (`config_one_tree`): a link saved before the switch still opens. Any
 * other path stays. The API moves the files the same way
 * (apps/api/src/projects/one-tree/paths.ts `destinationOf`).
 */
export function oneTreeDrivePath(path: string): string {
  if (path !== PROJECT_FOLDER_DIR && !path.startsWith(`${PROJECT_FOLDER_DIR}/`)) return path;
  const [first, ...rest] = path.slice(PROJECT_FOLDER_DIR.length + 1).split('/');
  const top = first === PROJECT_FOLDER_MEMORY_DIR ? WORKSPACE_MEMORY_FOLDER_DIR : first === PROJECT_FOLDER_APPS_DIR ? `${CONFIG_TREE_ROOT}/apps` : first ? `${CONFIG_TREE_ROOT}/${first}` : CONFIG_TREE_ROOT;
  return [top, ...rest].join('/');
}
