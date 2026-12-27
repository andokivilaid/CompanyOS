'use client';

import type { FileExplorerSource } from '../project/explorer-source';
import { useProjectFileSource as useMirrorFileSource } from '../project/file-source';
import { useFileList as useMirrorFileList } from '../project/hooks/use-file-list';
import { downloadFile } from '../../internal/files/runtime-files';
import { useWorkspaceVolumeSource } from '../../internal/files/session-workspace-volume';
import { volumeFileSource, workspaceFileSource } from './file-source';
import { useFileEventInvalidation, useFileSearch, useGitStatus, useServerHealth } from './hooks';
import { useDirectoryDownload } from './hooks/use-directory-download';
import { useFileCommitDiff, useFileHistory } from './hooks/use-file-history';
import { useFileList } from './hooks/use-file-list';
import {
  useFileCopy,
  useFileCreate,
  useFileDelete,
  useFileMkdir,
  useFileRename,
  useFileUpload,
} from './hooks/use-file-mutations';

/**
 * Live-sandbox explorer source: writable, searchable, health-gated. Reads the
 * active sandbox's daemon (via the server store), so it is a module
 * constant — no provider needed beyond the explorer's own store.
 */
export const sandboxExplorerSource: FileExplorerSource = {
  capabilities: {
    write: true,
    search: true,
    hiddenToggle: true,
    gitStatusChip: true,
    followsSession: true,
  },
  /** A parked legacy session reads its Git mirror. Volume bytes go through the file client; only a parked volume edits in place. */
  useFileViewerSource: () => {
    const { parked } = useServerHealth();
    const source = useWorkspaceVolumeSource(parked);
    const mirror = useMirrorFileSource({ enabled: parked && source === 'other' });
    if (parked && source === 'other') return mirror;
    return source === 'volume' ? volumeFileSource : workspaceFileSource;
  },
  /** A volume owns the listing regardless of sandbox health. Only confirmed legacy sessions can use the box or a parked Git mirror. */
  useFileList: (dirPath) => {
    const { data: health, parked } = useServerHealth();
    const source = useWorkspaceVolumeSource(parked);
    const live = useFileList(dirPath, { enabled: source !== 'other' || (!parked && health?.healthy === true) });
    const mirror = useMirrorFileList(dirPath, { enabled: parked && source === 'other' });
    return parked && source === 'other' ? mirror : live;
  },
  useReadinessParked: () => {
    const { parked } = useServerHealth();
    const source = useWorkspaceVolumeSource(parked);
    return parked && source === 'other';
  },
  useGitStatus: () => {
    const { data: health } = useServerHealth();
    return useGitStatus({ enabled: health?.healthy === true });
  },
  useFileEventInvalidation,
  useFileSearch,
  useFileHistory,
  useFileCommitDiff,
  useFileUpload,
  useFileDelete,
  useFileMkdir,
  useFileRename,
  useFileCreate,
  useFileCopy,
  useDirectoryDownload,
  useDownloadFile: () => downloadFile,
};
