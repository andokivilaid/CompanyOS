/**
 * ArtifactPdfView — a PDF artifact on Android, whose WebView draws no PDF: the
 * file's bytes from its signed URL, drawn by the file preview's pdf.js page
 * (`PdfPreview`). The URL is the credential: the read sends no Authorization
 * header and no cookie, and the page gets the bytes, never the URL.
 */

import * as React from 'react';
import { View } from 'react-native';

import { PdfPreview } from '@/components/files/file-preview-documents';
import { FilePreviewBottomInsetContext } from '@/components/files/file-preview-webview';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { artifactHttpErrorAction } from '@/lib/artifacts/artifacts';
import { blobToDataURL } from '@/lib/files/hooks';
import { ANDROID_PAGE_MAX_BYTES } from '@/lib/files/preview-limits';

/** From opening to the first drawn page. Android's HTTP client has no timeout of its own. */
const FIRST_PAGE_TIMEOUT_MS = 60_000;

export type ArtifactPdfFailure = 'failed' | 'too-large';

export function ArtifactPdfView({
  url,
  background,
  bottomInset,
  onRefused,
  onFailure,
}: {
  /** The PDF under the artifact's signed content URL. */
  url: string;
  background: string;
  bottomInset: number;
  /** The signed URL was refused (403, 404, 410): it may only have expired. */
  onRefused: (status: number) => void;
  onFailure: (failure: ArtifactPdfFailure) => void;
}) {
  const [dataUrl, setDataUrl] = React.useState<string>();
  const [drawn, setDrawn] = React.useState(false);

  React.useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const response = await fetch(url, { credentials: 'omit', signal: controller.signal });
      if (controller.signal.aborted) return;
      if (artifactHttpErrorAction(response.status, false) === 'refresh') {
        onRefused(response.status);
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const tooLarge = Number(response.headers.get('content-length')) > ANDROID_PAGE_MAX_BYTES;
      const blob = tooLarge ? null : await response.blob();
      if (controller.signal.aborted) return;
      if (!blob || blob.size > ANDROID_PAGE_MAX_BYTES) {
        onFailure('too-large');
        return;
      }
      const data = await blobToDataURL(blob, 'artifact.pdf');
      if (!controller.signal.aborted) setDataUrl(data);
    };
    load().catch(() => {
      if (!controller.signal.aborted) onFailure('failed');
    });
    return () => controller.abort();
  }, [url, onRefused, onFailure]);

  React.useEffect(() => {
    if (drawn) return undefined;
    const timer = setTimeout(() => onFailure('failed'), FIRST_PAGE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [drawn, onFailure]);

  const onStatus = React.useCallback(
    (status: 'ready' | 'error') => (status === 'ready' ? setDrawn(true) : onFailure('failed')),
    [onFailure]
  );

  if (!dataUrl) {
    return (
      <View className="flex-1 items-center justify-center" style={{ backgroundColor: background }}>
        <KortixLoader />
      </View>
    );
  }
  return (
    <FilePreviewBottomInsetContext.Provider value={bottomInset}>
      <PdfPreview blobUrl={dataUrl} fileName="artifact.pdf" onStatus={onStatus} />
    </FilePreviewBottomInsetContext.Provider>
  );
}
