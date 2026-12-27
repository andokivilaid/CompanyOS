/**
 * useFilePreviewData — loads what `FilePreview` needs for one sandbox file.
 * Shared by `FileViewer` (full screen) and the session's file preview sheet, so
 * the load rules live in one place:
 *
 * - text types load as text; image / PDF / Office / zip / SQLite load as a
 *   blob; other binaries show a download prompt, so their bytes are never
 *   loaded
 * - an image, video and audio, and a PDF on iOS, stream to a cache file
 *   instead (`previewReadsFromFile`): the renderer reads `file://` and the
 *   bytes never enter JS. A failed download falls back to the blob read (an
 *   older daemon), except for media (`isMediaPreview`): its failed download is
 *   the error. The cache file is deleted when the preview closes.
 * - a file over the preview limits (`previewDecision`) is not fetched, and a
 *   fetched blob over the limit is never converted: the data URL is a second,
 *   larger copy in JS
 */
import { useEffect, useState } from 'react';
import { isSessionAttachmentRef } from '@kortix/sdk';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

import { useSessionFileSource } from '@/components/session/SessionFileScope';
import type { SandboxFile } from '@/api/types';
import { blobToDataURL, downloadSandboxFileForPreview, useSandboxFileBlob, useSandboxFileContent } from '@/lib/files/hooks';
import { log } from '@/lib/logger';
import { type SharedImageSource, useSharedImage } from '@/lib/files/shared-image';
import { previewDecision } from '@/lib/files/preview-limits';
import {
  FilePreviewType,
  getFilePreviewType,
  isMediaPreview,
  previewFetchKind,
  previewReadsFromFile,
} from '@/lib/files/preview-type';

interface FilePreviewDataOptions {
  /**
   * `false`: nothing is fetched. The session's file preview sheet passes it for
   * a file it does not render (`previewsInline`: a legacy Office file, a
   * tar).
   */
  enabled?: boolean;
}

export function useFilePreviewData(
  file: SandboxFile | null,
  sandboxUrl: string | undefined,
  { enabled = true }: FilePreviewDataOptions = {}
) {
  const source = useSessionFileSource();
  const stored = isSessionAttachmentRef(file?.path);
  const [blobUrl, setBlobUrl] = useState<string | undefined>();

  const previewType = file ? getFilePreviewType(file.name) : FilePreviewType.OTHER;
  // Blobs render from a data URL, text renders as text, and the rest (other
  // binaries) download instead of loading.
  const kind = previewFetchKind(previewType);
  const isBinaryFile = kind !== 'text';
  // Size from the directory listing, when it reports one.
  const listingDecision = file ? previewDecision({ size: file.size, previewType }) : 'preview';
  // An image the card (or a `show`) already loaded draws from the app's shared
  // image store: its native source, no blob read and no data URL (R38). A
  // failed draw (an expired token) falls back to the blob read.
  const shared = useSharedImage(source?.key ?? sandboxUrl, !source && enabled && previewType === FilePreviewType.IMAGE ? file?.path : null);
  // Per file: one failed draw sends only that file to the blob read.
  const [failedPath, setFailedPath] = useState<string | null>(null);
  const sharedFailed = !!file && failedPath === file.path;
  const imageSource: SharedImageSource | undefined = shared && !sharedFailed ? shared.source : undefined;
  const rendersBlob = kind === 'blob' && !imageSource;
  const shouldFetchText = enabled && !!file && !isBinaryFile && listingDecision !== 'too-large';
  // A failed cache download for this path sends it to the blob read; media
  // has no blob read, so the failure is its error.
  const media = isMediaPreview(previewType);
  const [fileFailure, setFileFailure] = useState<{ path: string; error: Error } | null>(null);
  const fileFailedPath = fileFailure?.path ?? null;
  const [fileAttempt, setFileAttempt] = useState(0);
  const shouldDownloadFile =
    enabled &&
    !!file &&
    !!(stored || source || sandboxUrl) &&
    rendersBlob &&
    listingDecision !== 'too-large' &&
    previewReadsFromFile(previewType, Platform.OS) &&
    fileFailedPath !== file.path;
  const shouldFetchBlob =
    enabled && !!file && rendersBlob && listingDecision !== 'too-large' && !shouldDownloadFile && !media && (!source || fileFailedPath !== file.path);
  const [cached, setCached] = useState<{ path: string; uri: string; size: number | undefined } | null>(null);
  const downloadPath = shouldDownloadFile ? file?.path : undefined;

  useEffect(() => {
    if (!downloadPath || (!stored && !source && !sandboxUrl)) {
      setCached(null);
      return;
    }
    let cancelled = false;
    let uri: string | null = null;
    setCached(null);
    downloadSandboxFileForPreview(sandboxUrl, downloadPath, source, file?.name).then(
      (result) => {
        uri = result.uri;
        if (cancelled) {
          FileSystem.deleteAsync(result.uri, { idempotent: true }).catch(() => {});
          return;
        }
        setCached({ path: downloadPath, ...result });
      },
      (error) => {
        if (cancelled) return;
        log.warn('[FilePreview] cache download failed:', error);
        setFileFailure({ path: downloadPath, error: error instanceof Error ? error : new Error(String(error)) });
      },
    );
    return () => {
      cancelled = true;
      if (uri) FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    };
  }, [downloadPath, file?.name, sandboxUrl, source, stored, fileAttempt]);
  const cachedFile = cached && cached.path === downloadPath ? cached : null;
  const cachedTooLarge = !!cachedFile && previewDecision({ size: cachedFile.size, previewType }) === 'too-large';

  const {
    data: textContent,
    isLoading: isLoadingText,
    error: textError,
    refetch: refetchText,
  } = useSandboxFileContent(
    shouldFetchText ? sandboxUrl : undefined,
    shouldFetchText ? file?.path : undefined
  );

  const {
    data: blob,
    isLoading: isLoadingBlob,
    error: blobError,
    refetch: refetchBlob,
  } = useSandboxFileBlob(
    shouldFetchBlob ? sandboxUrl : undefined,
    shouldFetchBlob ? file?.path : undefined
  );

  // The listing may not report a size; the fetched blob always does.
  const blobTooLarge = !!blob && previewDecision({ size: blob.size, previewType }) === 'too-large';

  // A conversion that fails shows the preview's error state, not a loader.
  const [convertError, setConvertError] = useState<Error | null>(null);
  useEffect(() => {
    let cancelled = false;
    setConvertError(null);
    if (blob && file?.path && !blobTooLarge) {
      blobToDataURL(blob, file.name).then(
        (url) => {
          if (!cancelled) setBlobUrl(url);
        },
        (error: unknown) => {
          if (cancelled) return;
          log.error('[FilePreview] blob conversion failed:', error);
          setBlobUrl(undefined);
          setConvertError(error instanceof Error ? error : new Error('The file could not be read.'));
        },
      );
    } else {
      setBlobUrl(undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [blob, file?.name, file?.path, blobTooLarge]);

  const mediaError = media && file && fileFailure?.path === file.path ? fileFailure.error : null;
  const readError = blobError || convertError || (source ? fileFailure?.error : mediaError);

  return {
    previewType,
    isBinaryFile,
    shouldFetchText,
    textContent,
    textError,
    blob,
    blobError: readError,
    blobTooLarge: blobTooLarge || cachedTooLarge,
    /** A `data:` URL from the blob read, or the cache file's `file://` URI. */
    blobUrl: cachedFile ? (cachedTooLarge ? undefined : cachedFile.uri) : blobUrl,
    /** The shared store's source for an image already loaded elsewhere, and its ratio. */
    imageSource,
    imageRatio: imageSource ? (shared?.ratio ?? null) : null,
    /** Called when `imageSource` fails to draw: read the file instead. */
    dropImageSource: () => setFailedPath(file?.path ?? null),
    isLoading: isLoadingText || isLoadingBlob || (shouldDownloadFile && !cachedFile),
    /** Loads again after a failure (a sandbox that was asleep). */
    retry: () => {
      if (shouldFetchText) void refetchText();
      if (shouldFetchBlob) void refetchBlob();
      if (shouldDownloadFile) setFileAttempt((n) => n + 1);
      if (mediaError || (source && fileFailure)) setFileFailure(null);
    },
    error: textError || readError,
    /** The size `FilePreview` checks against the preview limits. */
    size: cachedFile?.size ?? blob?.size ?? file?.size,
  };
}
