/**
 * Project Files feature — read-only, git-backed.
 *
 * Mirrors the sandbox `packages/ui/src/files/runtime` module's public surface but every
 * data hook reads from `/v1/projects/:projectId/files` via React context.
 */

export { ProjectFilesProvider } from './context';
export { FileExplorerSourceProvider } from './explorer-source';
export { gitRefExplorerSource } from './git-ref-explorer-source';
export { FilesStoreProvider } from '../../internal/stores/files-store';
export { useSelectedVersion } from './store/version-store';
export { DriveExplorer } from './components/drive-explorer';
export { DRIVE_ACTION_ROW_CLASS } from './components/drive-toolbar';
export { FileExplorerPage } from './components/file-explorer-page';
export { getFileIcon } from './components/file-icon';
