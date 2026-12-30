/**
 * Size limits for in-app file previews.
 *
 * A preview copies a file several times on the JS thread (string, data URL,
 * HTML template, WebView bridge), so large sandbox files are refused or
 * truncated before they reach a renderer. The Download action stays available
 * for every file.
 */

import {
  type FilePreviewType,
  isMediaPreview,
  previewFetchKind,
  previewReadsFromFile,
} from '@/lib/files/preview-type';

const KB = 1024;
const MB = 1024 * KB;

/** Text-like files at or below this size render in full. */
export const TEXT_PREVIEW_MAX_BYTES = 1 * MB;
/** Text-like files at or below this size render truncated; larger ones are refused. */
export const TEXT_TRUNCATE_MAX_BYTES = 5 * MB;
/** How much of a truncated text file is displayed. */
export const TEXT_TRUNCATE_DISPLAY_BYTES = 200 * KB;
/** Binary files (image, PDF, Office, archive, database) at or below this size are previewed. */
export const BINARY_PREVIEW_MAX_BYTES = 15 * MB;
/**
 * The same limit for a file an Android WebView page carries as base64. That
 * WebView loads no inline page over about 20 MB and reports nothing, and a file
 * takes about twice its size there: 10 MB draws, 11 MB stays blank.
 */
export const ANDROID_PAGE_MAX_BYTES = 10 * MB;
/**
 * Video and audio at or below this size play in the sheet. They stream to a
 * cache file and never enter JS, so the cap is the download, not memory.
 */
export const MEDIA_PREVIEW_MAX_BYTES = 200 * MB;
/** JSON is parsed and pretty-printed only below this length. */
export const JSON_PRETTY_PRINT_MAX_CHARS = 1 * MB;
/** CSV preview renders at most this many columns. */
export const CSV_MAX_COLUMNS = 50;

export type PreviewDecision = 'preview' | 'truncate' | 'too-large';

/**
 * Decides how a file of `size` bytes is previewed. An unknown size previews,
 * because the directory listing does not always report one.
 */
export function previewDecision({
  size,
  previewType,
  os,
}: {
  size: number | null | undefined;
  previewType: FilePreviewType;
  os: string;
}): PreviewDecision {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return 'preview';

  if (isMediaPreview(previewType)) return size <= MEDIA_PREVIEW_MAX_BYTES ? 'preview' : 'too-large';
  const kind = previewFetchKind(previewType);
  if (kind !== 'text') {
    const inPage = os === 'android' && kind === 'blob' && !previewReadsFromFile(previewType, os);
    return size <= (inPage ? ANDROID_PAGE_MAX_BYTES : BINARY_PREVIEW_MAX_BYTES) ? 'preview' : 'too-large';
  }
  if (size <= TEXT_PREVIEW_MAX_BYTES) return 'preview';
  if (size <= TEXT_TRUNCATE_MAX_BYTES) return 'truncate';
  return 'too-large';
}

/**
 * Cuts text to the truncated display length. String length (UTF-16 code
 * units) approximates bytes; the cut never splits a surrogate pair.
 */
export function truncateForPreview(content: string): { text: string; truncated: boolean } {
  if (content.length <= TEXT_TRUNCATE_DISPLAY_BYTES) return { text: content, truncated: false };
  let end = TEXT_TRUNCATE_DISPLAY_BYTES;
  const last = content.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: content.slice(0, end), truncated: true };
}
