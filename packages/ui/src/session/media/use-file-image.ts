'use client';

import { isSandboxNotReadyError } from '@kortix/sdk';
import { useMemo } from 'react';

import type { FileSource } from '../../files/viewer/file-source';
import { useHeicBlob } from '../../internal/hooks/use-heic-url';
import { isHeicFile } from '../../internal/lib/utils/heic-convert';
import type { MediaSource } from './media-viewer';

/**
 * An image file as an address the browser draws. `source` is fixed per mount
 * (its hooks run here). `on`: read the bytes now.
 */
export function useFileImage(source: FileSource, path: string, on: boolean): MediaSource {
  const svg = /\.svg$/i.test(path);
  // An SVG arrives as text. Through an image it draws static, with no script and no fetch.
  const text = source.useFileContent(on && svg ? path : null);
  const bytes = source.useBinaryBlob(on && !svg ? path : null);
  const markup = text.data?.type === 'text' ? text.data.content : null;
  const drawing = useMemo(() => (markup === null ? null : new Blob([markup], { type: 'image/svg+xml' })), [markup]);
  const heic = isHeicFile(path);
  const made = useHeicBlob(svg ? drawing : heic ? bytes.blob : null, path);
  if (svg) return { src: made.url, failed: (!!text.error && !isSandboxNotReadyError(text.error)) || (!!text.data && markup === null) };
  const src = heic ? made.url : bytes.blobUrl;
  return { src, failed: !src && !!bytes.error && !bytes.isLoading };
}
