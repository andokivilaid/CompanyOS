'use client';

import { useQuery } from '@tanstack/react-query';

import { sessionDriveFileFor, sessionDriveMountPath, useCurrentFilesScope } from '../../internal/files/session-drive-files';
import { driveFileHref } from '../drives/drive-path-param';

/** The Drive page's link to a file an agent named by its mount (`/drives/agent/plan.md`). Null for a file that is not in Drive. */
export function useDriveLink(path: string): string | null {
  const scope = useCurrentFilesScope();
  const mount = sessionDriveMountPath(path);
  const file = useQuery({
    queryKey: ['drive-file-link', scope?.projectId, scope?.sessionId, mount],
    queryFn: () => sessionDriveFileFor(mount!, scope),
    enabled: !!mount && !!scope,
    staleTime: Infinity,
  });
  return file.data && scope ? driveFileHref(scope.projectId, file.data.path) : null;
}
