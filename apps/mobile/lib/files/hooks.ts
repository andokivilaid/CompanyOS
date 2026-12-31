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

/**
 * Frees a blob's bytes. React Native holds them, on Android in the app's Java
 * heap, until `close()` or until the JS engine collects the blob: dropping the
 * last reference can free nothing for minutes.
 */
function releaseBlob(blob: Blob): void {
  if ('close' in blob && typeof blob.close === 'function') blob.close();
}

// React Native Blob has no text() method.
function attachmentText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onloadend = () => releaseBlob(blob);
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

/**
 * Read a file as a data URL; one that `tooLarge` refuses reports its size alone.
 * The bytes go through a cache file: every body `fetch` reads leaves a copy in
 * Android's Java heap until the JS engine collects it. A failed download falls
 * back to the blob read (raw bytes, then the base64 content read).
 */
export function useSandboxFileDataUrl(
  sandboxUrl: string | undefined,
  filePath: string | undefined,
  fileName: string | undefined,
  tooLarge: (size: number | undefined) => boolean,
) {
  const source = useSessionFileSource();
  return useQuery({
    queryKey: fileKeys.blob(source?.key ?? sandboxUrl ?? '', filePath || ''),
    queryFn: async ({ signal }): Promise<{ size: number | undefined; dataUrl?: string }> => {
      if (!filePath) throw new Error('Missing path');
      const file = await downloadSandboxFileForPreview(sandboxUrl, filePath, source, fileName).catch(() => null);
      if (file) {
        try {
          signal.throwIfAborted();
          return { size: file.size, dataUrl: tooLarge(file.size) ? undefined : await fileToDataURL(file.uri, fileName ?? filePath) };
        } finally {
          FileSystem.deleteAsync(file.uri, { idempotent: true }).catch(() => {});
        }
      }
      const blob = await (isSessionAttachmentRef(filePath) ? fetchSessionAttachment(filePath, signal)
        : source ? source.files.readBlob(filePath, signal) : readBlob(filePath, sandboxUrl, signal));
      const { size } = blob;
      if (tooLarge(size)) {
        releaseBlob(blob);
        return { size };
      }
      return { size, dataUrl: await blobToDataURL(blob, fileName) };
    },
    enabled: !!(source || sandboxUrl) && !!filePath,
    staleTime: source ? 0 : 10 * 60_000,
    // The data URL holds the whole file: drop it when the viewer closes.
    gcTime: 0,
  });
}

/** The authenticated request that reads one file's bytes, from whichever store holds it. */
export function sandboxFileRequest(sandboxUrl: string | undefined, filePath: string, source?: SessionFileSource | null) {
  return isSessionAttachmentRef(filePath) ? sessionAttachmentDownloadRequest(filePath)
    : source ? source.files.downloadRequest(filePath) : fileDownloadRequest(filePath, sandboxUrl);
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
  const request = await sandboxFileRequest(sandboxUrl, filePath, source);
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

/** A cache file as a data URL, typed by the file's name. */
export async function fileToDataURL(uri: string, name: string): Promise<string> {
  const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });
  return `data:${getMimeTypeFromExtension(name.split('.').pop() ?? '') ?? 'application/octet-stream'};base64,${base64}`;
}

/**
 * Convert blob to data URL, optionally fixing the mime type based on file extension.
 * Releases the blob: the caller reads its size first.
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
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.onloadend = () => releaseBlob(blob);
    reader.readAsDataURL(blob);
  });
}

