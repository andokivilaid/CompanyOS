import { PROJECT_FOLDER_DIR } from '@kortix/shared';

/**
 * The names Drive's places carry on every surface: the folder tree, the
 * breadcrumb, the session's Drive row, the mount picker. Display only: a path,
 * a link and a mount keep their stored names.
 */
type DriveCopy = (key: string, values?: { name: string }) => string;

const absolute = (path: string) => (path.startsWith('/') ? path : `/${path}`);

/** Kortix's own top-level folders by their one name; undefined: the folder shows its own. */
export function driveDisplayLabel(path: string, t: DriveCopy): string | undefined {
  const root = absolute(path);
  const projectFiles = t('projectFiles');
  if (root === PROJECT_FOLDER_DIR) return projectFiles;
  if (root === '/Users') return t('users');
  // A folder someone gave the project folder's name, or the name of a session's own /workspace, says what it is.
  if ([`/${projectFiles}`, '/workspace'].some((taken) => taken.toLowerCase() === root.toLowerCase())) return t('namedFolder', { name: root.slice(1) });
}

/** A Drive path in those names: `/Project/studio` is "Project files / studio". */
export function driveLocationLabel(path: string, t: DriveCopy): string {
  const [top, ...rest] = path.split('/').filter(Boolean);
  return top ? [driveDisplayLabel(top, t) ?? top, ...rest].join(' / ') : t('allFiles');
}

/** Where sessions see a path of the project folder (`/drives/project/…`), or null: any other folder's mount differs by session. */
export function driveMountHint(path: string): string | null {
  const root = absolute(path);
  return root === PROJECT_FOLDER_DIR || root.startsWith(`${PROJECT_FOLDER_DIR}/`) ? `/drives/project${root.slice(PROJECT_FOLDER_DIR.length)}` : null;
}
