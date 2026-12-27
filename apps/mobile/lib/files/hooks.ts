/** Session-scoped file queries and authenticated stream-to-disk downloads. */

import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import * as FileSystem from 'expo-file-system/legacy';
import { ApiError, fetchSessionAttachment, fileDownloadRequest, isSessionAttachmentRef, readBlob, readFile, sessionAttachmentDownloadRequest } from '@kortix/sdk';
import { useSessionFileSource, type SessionFileSource } from '@/components/session/SessionFileScope';

// ============================================================================
// Query Keys
// ============================================================================

export const fileKeys = {
  all: ['files'] as const,
  sandbox: (sandboxUrl: string) => [...fileKeys.all, 'sandbox', sandboxUrl] as const,
  list: (sandboxUrl: string, path: string) => [...fileKeys.sandbox(sandboxUrl), path] as const,
  file: (sandboxUrl: string, path: string) => [...fileKeys.sandbox(sandboxUrl), 'file', path] as const,
  blob: (sandboxUrl: string, path: string) => [...fileKeys.sandbox(sandboxUrl), 'blob', path] as const,
};

// ============================================================================
// Reads
// ============================================================================

// React Native Blob has no text() method.
function attachmentText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.readAsText(blob);
  });
}

/** Read text through the persistent provider, or legacy daemon when scoped to one. */
export function useSandboxFileContent(
  sandboxUrl: string | undefined,
  filePath: string | undefined,
  options?: Omit<UseQueryOptions<string, Error>, 'queryKey' | 'queryFn'>
) {
  const source = useSessionFileSource();
  return useQuery({
    queryKey: fileKeys.file(source?.key ?? sandboxUrl ?? '', filePath || ''),
    queryFn: async ({ signal }) => {
      if (!filePath) throw new Error('Missing path');
      if (isSessionAttachmentRef(filePath)) return attachmentText(await fetchSessionAttachment(filePath, signal));
      if (!source && !sandboxUrl) throw new Error('Missing source');
      if (source) return (await source.files.rawResponse(filePath, { signal })).text();
      return (await readFile(filePath, sandboxUrl, signal)).content;
    },
    enabled: !!(source || sandboxUrl) && !!filePath,
    staleTime: source ? 0 : 5 * 60_000,
    ...options,
  });
}

/** Read a file as a Blob: raw bytes first, the base64 content read as the fallback. */
export function useSandboxFileBlob(
  sandboxUrl: string | undefined,
  filePath: string | undefined,
  options?: Omit<UseQueryOptions<Blob, Error>, 'queryKey' | 'queryFn'>
) {
  const source = useSessionFileSource();
  return useQuery({
    queryKey: fileKeys.blob(source?.key ?? sandboxUrl ?? '', filePath || ''),
    queryFn: async ({ signal }) => {
      if (!filePath) throw new Error('Missing path');
      if (isSessionAttachmentRef(filePath)) return fetchSessionAttachment(filePath, signal);
      if (!source && !sandboxUrl) throw new Error('Missing source');
      return source ? source.files.readBlob(filePath, signal) : readBlob(filePath, sandboxUrl, signal);
    },
    enabled: !!(source || sandboxUrl) && !!filePath,
    staleTime: source ? 0 : 10 * 60_000,
    // A blob can hold a whole preview-sized file; release it soon after the viewer closes.
    gcTime: 60_000,
    ...options,
  });
}

/**
 * Download a file straight to the cache directory from its storage provider.
 * The bytes stream to disk natively and never enter the JS heap, so this works
 * for files too large to preview. Returns the local file:// URI.
 */
export async function downloadSandboxFileToCache(
  sandboxUrl: string | undefined,
  filePath: string,
  fileName: string,
  source?: SessionFileSource | null,
): Promise<string> {
  if (!isSessionAttachmentRef(filePath) && !source && !sandboxUrl) throw new Error('No file source');
  const request = await (isSessionAttachmentRef(filePath) ? sessionAttachmentDownloadRequest(filePath)
    : source ? source.files.downloadRequest(filePath) : fileDownloadRequest(filePath, sandboxUrl));
  const safe = fileName.replace(/[^A-Za-z0-9._-]/g, '_');
  const target = `${FileSystem.cacheDirectory}download-${Date.now()}-${++downloadSeq}-${safe}`;
  const result = await FileSystem.downloadAsync(request.url, target, { headers: request.headers });
  const contentType = Object.entries(result.headers).find(
    ([name]) => name.toLowerCase() === 'content-type',
  )?.[1];
  // A text/html body for a non-HTML file is the SPA shell of a stale proxy, not the file.
  const isSpaShell = !isSessionAttachmentRef(filePath) && (contentType ?? '').includes('text/html') && !/\.html?$/i.test(filePath);
  if (result.status !== 200 || isSpaShell) {
    FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
    throw new ApiError(`Failed to download file: ${result.status}`, { status: result.status });
  }
  return result.uri;
}

/**
 * Download a file for an in-app preview: a unique cache file per call, so two
 * previews of one name never share a file. The bytes stream to disk natively
 * (no base64 copy in JS). Returns the `file://` URI and the size on disk. The
 * caller deletes the file when the preview closes.
 */
let downloadSeq = 0;
export async function downloadSandboxFileForPreview(
  sandboxUrl: string | undefined,
  filePath: string,
  source?: SessionFileSource | null,
  name?: string,
): Promise<{ uri: string; size: number | undefined }> {
  const uri = await downloadSandboxFileToCache(sandboxUrl, filePath, name ?? (filePath.split('/').pop() || 'file'), source);
  const info = await FileSystem.getInfoAsync(uri);
  return { uri, size: info.exists ? info.size : undefined };
}

// ============================================================================
// Utilities
// ============================================================================

/**
 * Get proper mime type from file extension
 */
function getMimeTypeFromExtension(extension: string): string | null {
  const mimeTypes: Record<string, string> = {
    // Images
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'png': 'image/png',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'svg': 'image/svg+xml',
    'bmp': 'image/bmp',
    'ico': 'image/x-icon',
    'heic': 'image/heic',
    'heif': 'image/heif',
    // Videos
    'mp4': 'video/mp4',
    'webm': 'video/webm',
    'mov': 'video/quicktime',
    'avi': 'video/x-msvideo',
    // Documents
    'pdf': 'application/pdf',
    'doc': 'application/msword',
    'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls': 'application/vnd.ms-excel',
    'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt': 'application/vnd.ms-powerpoint',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return mimeTypes[extension.toLowerCase()] || null;
}

/**
 * Convert blob to data URL, optionally fixing the mime type based on file extension
 */
export async function blobToDataURL(blob: Blob, filePath?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      let dataUrl = reader.result as string;

      // If the blob has application/octet-stream mime type and we have a file path,
      // try to fix the mime type based on the file extension
      if (blob.type === 'application/octet-stream' && filePath) {
        const ext = filePath.split('.').pop()?.toLowerCase() || '';
        const correctMimeType = getMimeTypeFromExtension(ext);
        if (correctMimeType) {
          // Replace the incorrect mime type in the data URL
          dataUrl = dataUrl.replace(
            'data:application/octet-stream',
            `data:${correctMimeType}`
          );
        }
      }

      resolve(dataUrl);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

