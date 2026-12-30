/**
 * useChangeOutputFile — one output of a change request, read at the change's
 * head commit through `@kortix/sdk` `workspaceFileRawRequest` (the contract in
 * `preview-sdk-contract.md`: `GET /v1/workspaces/:id/files/raw?path&ref`).
 *
 * The bytes stream to a cache file (the iOS native viewer, Share and Download
 * read it), and, by viewer, to the file's text or a base64 data URL. A file over
 * `outputPreviewMaxBytes` keeps the cache file only: the sheet offers Share
 * and Download. A head commit's file never changes, so a loaded file stays
 * fresh until it leaves the cache (1 min after its sheet closes).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import { ApiError, workspaceFileRawRequest } from '@kortix/sdk';

import { fileToDataURL } from '@/lib/files/hooks';
import { projectKeys } from '@/lib/projects/hooks';
import {
  outputPreviewMaxBytes,
  outputViewerInput,
  outputViewerKind,
  splitOutputPath,
  type OutputViewerKind,
} from '@/lib/review/change-outputs';

export interface LoadedOutputFile {
  name: string;
  kind: OutputViewerKind;
  /** `file://` cache copy of the exact bytes. */
  uri: string;
  size: number;
  /** Over the preview limit: nothing is drawn. */
  tooLarge: boolean;
  text: string | null;
  dataUrl: string | null;
}

/** A cache folder per head ref, so two changes' `report.pdf` never collide. */
function cachePath(ref: string, path: string): string {
  const folder = ref.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'head';
  const file = path.replace(/^\/+/, '').replace(/[^A-Za-z0-9._/-]/g, '_');
  return `${FileSystem.cacheDirectory}review-outputs/${folder}/${file}`;
}

async function loadOutputFile(projectId: string, path: string, ref: string): Promise<LoadedOutputFile> {
  const { name } = splitOutputPath(path);
  const kind = outputViewerKind(name, Platform.OS);
  const input = outputViewerInput(kind);
  const uri = cachePath(ref, path);
  await FileSystem.makeDirectoryAsync(uri.slice(0, uri.lastIndexOf('/')), { intermediates: true }).catch(() => {});
  const request = await workspaceFileRawRequest(projectId, path, ref);
  const { status } = await FileSystem.downloadAsync(request.url, uri, { headers: request.headers });
  if (status !== 200) {
    // The cache file holds the error's body.
    FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    throw new ApiError(`Failed to read file: ${status}`, { status });
  }
  const info = await FileSystem.getInfoAsync(uri);
  const size = info.exists ? info.size : 0;
  const tooLarge = size > outputPreviewMaxBytes(input, Platform.OS);
  return {
    name,
    kind,
    uri,
    size,
    tooLarge,
    text: !tooLarge && input === 'text' ? await FileSystem.readAsStringAsync(uri) : null,
    dataUrl: !tooLarge && input === 'data-url' ? await fileToDataURL(uri, name) : null,
  };
}

/** HTTP status of a failed read, when the server answered. */
export function outputErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

export function useChangeOutputFile(projectId: string, path: string | null, ref: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['review', 'change-output', projectId, ref, path],
    queryFn: () =>
      loadOutputFile(projectId, path!, ref).catch((error: unknown) => {
        // A later write changed a held change: its diff, read again, names the new ref.
        const crId = /^held:([^:]+):/.exec(ref)?.[1];
        if (crId && outputErrorStatus(error) === 404) void queryClient.invalidateQueries({ queryKey: projectKeys.changeRequestDiff(projectId, crId) });
        throw error;
      }),
    enabled: !!projectId && !!path && !!ref,
    staleTime: Infinity,
    gcTime: 60_000,
    // A missing file, a hidden one or one over the server cap does not come back on a retry.
    retry: (count, error) => {
      const status = outputErrorStatus(error);
      if (status === 400 || status === 403 || status === 404 || status === 413) return false;
      return count < 1;
    },
  });
}
