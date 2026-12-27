'use client';

import { useFileContent } from '../../files/runtime/hooks/use-file-content';
import { NO_OWNER, readOwnedAttachmentPart, useSessionFileSource } from '../../files/runtime/session-file-source';
import { type FileOwner, useFilePreview } from '../../internal/stores/file-preview-store';
import {
  fetchAttachmentPart,
  fetchSessionAttachment,
  isAttachmentPartRef,
  isSandboxNotReadyError,
  isSessionAttachmentRef,
} from '@kortix/sdk';
import { useEffect, useMemo, useState } from 'react';

/**
 * Detect whether a URL string is a local sandbox filesystem path
 * (e.g. /workspace/uploads/...) rather than a valid HTTP/data/blob URL.
 * Matches the pattern used in tool-renderers.tsx.
 */
export function isLocalSandboxFilePath(value: string): boolean {
  if (!value) return false;
  if (/^(https?:|data:|blob:)/i.test(value)) return false;
  return value.startsWith('/');
}

/**
 * Resolve a raw `src` — sandbox path OR ready-made URL — to something an
 * `<img>` can load.
 *
 * Extracted from `SandboxImage` so callers that need the resolved URL for
 * something else (a lightbox, a download) can get it without also inheriting
 * SandboxImage's markup, which hardcodes an 80px minimum on its loading and
 * error states and so cannot be used at thumbnail size.
 */
function useAttachmentPartBlobUrl(src: string, owner?: FileOwner): { url: string | null; loading: boolean } {
  const isRef = isAttachmentPartRef(src) || isSessionAttachmentRef(src);
  const key = owner ? JSON.stringify([owner.projectId, owner.sessionId, src]) : src;
  const [state, setState] = useState<{ key: string; url: string | null; loading: boolean }>({
    key: '',
    url: null,
    loading: false,
  });

  useEffect(() => {
    if (!isRef) return;
    const abort = new AbortController();
    let objectUrl: string | null = null;
    void (async () => {
      try {
        const blob = await (isSessionAttachmentRef(src)
          ? fetchSessionAttachment(src)
          : owner ? readOwnedAttachmentPart(owner, src, abort.signal) : fetchAttachmentPart(src));
        if (abort.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ key, url: objectUrl, loading: false });
      } catch {
        if (!abort.signal.aborted) setState({ key, url: null, loading: false });
      }
    })();
    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [isRef, key, src, owner]);

  if (!isRef) return { url: null, loading: false };
  return state.key === key
    ? { url: state.url, loading: state.loading }
    : { url: null, loading: true };
}

export function useSandboxImageSrc(src: string): {
  resolvedSrc: string | null;
  isLoading: boolean;
} {
  const { owner } = useFilePreview();
  const partRef = useAttachmentPartBlobUrl(src, isAttachmentPartRef(src) ? owner : undefined);
  // A part reference is a daemon path, so it must be answered before the
  // workspace-path branch below claims it.
  const isLocalPath = !isAttachmentPartRef(src) && isLocalSandboxFilePath(src);
  const ownFile = useSessionFileSource(owner ?? NO_OWNER).useBinaryBlob(owner && isLocalPath ? src : null);

  // Strip /workspace/ prefix since the SDK expects paths relative to project root
  const fileContentPath = useMemo(() => {
    if (owner || !isLocalPath) return null;
    return src.replace(/^\/workspace\//, '');
  }, [owner, isLocalPath, src]);

  const {
    data: fileContentData,
    isLoading,
    error,
  } = useFileContent(fileContentPath, {
    enabled: !!fileContentPath,
  });

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const hasBase64 = fileContentData?.encoding === 'base64' && !!fileContentData?.content;

  useEffect(() => {
    if (!(fileContentData?.encoding === 'base64' && fileContentData.content)) {
      setBlobUrl(null);
      return;
    }
    const binary = atob(fileContentData.content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: fileContentData.mimeType || 'image/png' });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [fileContentData]);

  if (isAttachmentPartRef(src) || isSessionAttachmentRef(src)) {
    return { resolvedSrc: partRef.url, isLoading: partRef.loading };
  }

  if (owner && isLocalPath) return { resolvedSrc: ownFile.blobUrl, isLoading: ownFile.isLoading };

  return {
    resolvedSrc: isLocalPath ? blobUrl : src,
    // A readiness 503 (parked/booting sandbox) counts as loading, not failure:
    // useFileContent keeps polling while it lasts, so the image resolves on
    // its own once the box is up — meanwhile show the skeleton, never the
    // "Image unavailable" box.
    isLoading:
      isLocalPath && (isLoading || (hasBase64 && !blobUrl) || isSandboxNotReadyError(error)),
  };
}
