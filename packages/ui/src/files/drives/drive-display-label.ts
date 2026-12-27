import { PROJECT_FOLDER_DIR } from '@kortix/shared';

/** Display only: a real top-level Workspace folder keeps its path and a distinct label. */
export function driveDisplayLabel(path: string, t: (key: string, values?: { name: string }) => string): string | undefined {
  const root = path.startsWith('/') ? path : `/${path}`;
  if (root === PROJECT_FOLDER_DIR) return t('workspaceFolder');
  if (root.toLowerCase() === '/workspace') return t('namedFolder', { name: root.slice(1) });
}
