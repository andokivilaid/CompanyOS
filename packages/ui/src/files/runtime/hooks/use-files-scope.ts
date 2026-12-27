'use client';

import { useRuntimeStore } from '@kortix/sdk/react';
import { useSessionFilesScopeId } from '../../../internal/files/session-drive-files';

export function filesScopeKey(serverUrl: string, session: string): string {
  return session ? `workspace-volume:${session}` : serverUrl;
}

/**
 * The scope the workspace file queries are cached under (the `serverUrl` slot
 * of `fileContentKeys`, `binaryBlobKeys`, `fileListKeys`): the open session
 * whose workspace the file client reads, else the runtime. The session wins:
 * the runtime URL can be the empty one, the default sandbox a self-hosted
 * deployment resolves with no runtime bound, or a stale one, and any of those
 * shared by two sessions let one session's cached bytes answer another's read
 * of the same path.
 */
export function useFilesScope(): string {
  const serverUrl = useRuntimeStore((s) => s.getActiveServerUrl());
  const session = useSessionFilesScopeId();
  return filesScopeKey(serverUrl, session);
}
