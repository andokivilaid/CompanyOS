'use client';

import { useSessionDriveFile } from '../../internal/files/session-drive-files';
import type { FileOwner } from '../../internal/stores/file-preview-store';
import { driveFileHref } from '../drives/drive-path-param';

/** The Drive page's link to a file an agent named by its mount (`/drives/agent/plan.md`), in `owner`'s session, else the open one. Null for a file that is not in Drive. */
export function useDriveLink(path: string, owner?: FileOwner): string | null {
  const { data: file, projectId } = useSessionDriveFile(path, owner);
  return file && projectId ? driveFileHref(projectId, file.path) : null;
}
