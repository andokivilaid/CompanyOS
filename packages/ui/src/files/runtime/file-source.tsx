'use client';

import { toDaemonPath } from '@kortix/sdk';
import { binaryBlobKeys, useRuntimeStore } from '@kortix/sdk/react';
import type { QueryFilters } from '@tanstack/react-query';
import type { FileSource } from '../viewer';
import { clearMissingFileReadsUnder } from '../../internal/files/file-read-retry';
import { downloadFile, readFileAsBlob, saveFile, uploadFile } from '../../internal/files/runtime-files';
import { sessionFilesScope } from '../../internal/files/session-drive-files';
import { volumeBlobVersion } from '../../internal/files/session-workspace-volume';
import { useFileContent } from './hooks';
import { useBinaryBlob } from './hooks/use-binary-blob';
import { useMediaStream } from './hooks/use-media-stream';
import { useFileRefresh } from './hooks/use-file-refresh';
import { filesScopeKey } from './hooks/use-files-scope';
import { useViewerImage } from './hooks/use-shared-image';
// Do not import this component through the project-files barrel. The barrel
// reaches useGitStatus through useChangeRequests and re-enters packages/ui/src/files/runtime.
// Webpack cannot evaluate that async cycle while building this module constant.
import { FilePathBreadcrumbs } from '../project/components/file-breadcrumbs';

/**
 * Live-workspace data source for the shared file viewer/modal. The hooks are
 * module-stable and read the active sandbox, so this is a module constant.
 */
export const workspaceFileSource: FileSource = {
  id: 'sandbox-workspace',
  useFileContent,
  useBinaryBlob,
  download: downloadFile,
  read: readFileAsBlob,
  upload: uploadFile,
  Breadcrumbs: FilePathBreadcrumbs,
  useRefresh: useFileRefresh,
  useSharedImage: useViewerImage,
  useMediaStream,
};

/**
 * The same workspace while its computer is parked and its /workspace is its
 * Workspace Volume: the file client reads and writes the volume, so the viewer
 * edits in place (a save lands on the exact path, only on the version read) and
 * every previewer reads these bytes instead of the box's preview server
 * (`bytesOnly`). Its own id: a swap remounts the viewer.
 */
export const volumeFileSource: FileSource = {
  ...workspaceFileSource,
  id: 'sandbox-workspace-volume',
  bytesOnly: true,
  volumeOwner: 'open',
  editablePreview: true,
  save: async (filePath, file, revision) => {
    const scope = sessionFilesScope();
    const serverUrl = useRuntimeStore.getState().getActiveServerUrl();
    const saved = await saveFile(filePath, file, revision);
    if (!scope) return saved;

    const { queryClient, projectId, sessionId } = scope;
    const key = filesScopeKey(serverUrl, `${projectId}/${sessionId}`);
    const writtenPath = toDaemonPath(saved.path);
    const filters: QueryFilters = {
      queryKey: binaryBlobKeys.all,
      // A file card and the explorer can use relative and absolute paths for the same file.
      predicate: ({ queryKey: [, , cachedScope, path] }) =>
        cachedScope === key && typeof path === 'string' && toDaemonPath(path) === writtenPath,
    };
    clearMissingFileReadsUnder(key, saved.path);
    // A read already in flight can still be from before the write. Cancel it
    // and refresh even cached previews closed while the save was in flight.
    await queryClient.cancelQueries(filters);
    // A read uses the open session. If the person navigated away, only mark
    // the saved session's cache stale; do not refetch it through the new session.
    const sameScope = sessionFilesScope() === scope && useRuntimeStore.getState().getActiveServerUrl() === serverUrl;
    await queryClient.invalidateQueries({ ...filters, refetchType: sameScope ? 'all' : 'none' });
    return saved;
  },
  versionOf: volumeBlobVersion,
};
