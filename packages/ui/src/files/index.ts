/**
 * @kortix/ui/files — Browse and edit files. Project files are the git-backed repo
 * (`ProjectFilesProvider` + `DriveExplorer` / `FileExplorerPage`); sandbox files are a live
 * session's workspace (`SandboxFileExplorer`, needs a mounted `useSession`).
 */
export {
  saveDriveFile,
  useDismissDriveConflict,
  useDriveAvailability,
  useDriveConflicts,
  useDriveFolder,
  useFolderAccess,
  useFolderPrincipals,
  useInvalidateDrives,
  useProjectDrive,
  useShareFolder,
  useUnshareFolder,
} from './drives/use-drives';
export {
  DriveStorageSummary,
  formatStorageBytes,
  StorageMeter,
  StorageNotice,
  storageTone,
  type StorageTone,
  useDriveLimitMessage,
  useDriveUsage,
  useFolderMountNotice,
} from './drives/drive-storage';
export { driveDisplayLabel, driveMountHint } from './drives/drive-display-label';
export { drivePathFromParam, drivePathToParam, driveUrlWithPath } from './drives/drive-path-param';
export { FilePreviewHost } from './file-preview-host';
export { FilesStoreProvider, getFileIcon } from './project';
export { ChangeRequestDetailDialog } from './project/components/change-request-detail-dialog';
export { DiffRenderer } from './project/components/diff-renderer';
export { DriveExplorer } from './project/components/drive-explorer';
export { DriveActionRow } from './project/components/drive-toolbar';
export { DriveUploadTray } from './project/components/drive-upload-tray';
export { ListingSkeleton } from './project/components/explorer-listing';
export { FileExplorerPage } from './project/components/file-explorer-page';
export { FileThumbnail } from './project/components/file-thumbnail';
export { ListedItemDialog } from './project/components/listed-item';
export { ProjectFilesProvider, useProjectContext } from './project/context';
export {
  FileExplorerSourceProvider,
  type ExplorerQueryResult,
  type FileExplorerSource,
  type ListedAccessRequest,
} from './project/explorer-source';
export { gitRefExplorerSource } from './project/git-ref-explorer-source';
export { useChangeRequestRecovery } from './project/hooks/use-change-request-recovery';
export {
  changeRequestKeys,
  openChangeRequestListQuery,
  useChangeRequestDiff,
  useChangeRequestMergePreview,
  useCloseChangeRequest,
  useMergeChangeRequest,
  useRequestChangesOnChangeRequest,
} from './project/hooks/use-change-requests';
export { useSelectedVersion } from './project/store/version-store';
export { workspaceFileSource } from './runtime/file-source';
export { useDriveMediaStream } from './runtime/hooks/use-media-stream';
export { useWorkspaceSearch } from './runtime/hooks/use-workspace-search';
export { SandboxFileExplorer } from './runtime/sandbox-file-explorer';
export { CodeEditor } from './editor/lazy-code-editor';
