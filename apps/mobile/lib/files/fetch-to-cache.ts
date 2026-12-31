import { isSessionAttachmentRef } from '@kortix/sdk';
import * as FileSystem from 'expo-file-system/legacy';

import type { SandboxFile } from '@/api/types';
import type { useSessionFileSource } from '@/components/session/SessionFileScope';
import { downloadSandboxFileToCache } from './hooks';

/** Sandbox paths are absolute; a relative one is workspace-relative. */
export function toSandboxFile(file: { name: string; path: string }): SandboxFile {
  const path = file.path.startsWith('/') || isSessionAttachmentRef(file.path) ? file.path : `/workspace/${file.path}`;
  return { name: file.name, path, type: 'file' } as SandboxFile;
}

let seq = 0;

/** The file's bytes in the cache, from the session's files or from its link. */
export async function fetchToCache(
  file: { name: string; path: string; uri?: string },
  sandboxUrl: string | undefined,
  source: ReturnType<typeof useSessionFileSource>,
): Promise<string> {
  if (!file.uri) return downloadSandboxFileToCache(sandboxUrl, toSandboxFile(file).path, file.name, source);
  const target = `${FileSystem.cacheDirectory}download-${Date.now()}-${++seq}-${file.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  // A picture still on the phone (just attached) is already a file.
  if (file.uri.startsWith('file:')) {
    await FileSystem.copyAsync({ from: file.uri, to: target });
    return target;
  }
  const { uri, status } = await FileSystem.downloadAsync(file.uri, target);
  if (status >= 400) {
    void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    throw new Error(`Download failed: ${status}`);
  }
  return uri;
}
