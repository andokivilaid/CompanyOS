import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';

/** The three parts of the project folder. */
export type ProjectFolderArea = 'memory' | 'apps' | 'other';

/**
 * Where a git path lands in the project folder: its part and its Drive path.
 * The project folder import and GitHub sync (projects/repo-sync) share it.
 */
export function projectFolderPath(path: string): { area: ProjectFolderArea; drivePath: string } {
  const [first, ...rest] = path.split('/');
  if (first === 'memory' && rest.length >= 1) return { area: 'memory', drivePath: `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}/${rest.join('/')}` };
  // A file directly in `apps/` is no app's (config-paths.ts `isContentPath`): it keeps its path.
  if (first === 'apps' && rest.length >= 2) return { area: 'apps', drivePath: `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}/${rest.join('/')}` };
  return { area: 'other', drivePath: `${PROJECT_FOLDER_DIR}/${path}` };
}
