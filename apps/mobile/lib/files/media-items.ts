/**
 * The images and videos the full view pages through, and how a reply's own
 * ones stand in the chat. Pure.
 */
import { safeHttpUrl } from '@kortix/shared';

import { FilePreviewType, getFilePreviewType } from './preview-type';

/** What the sheet shows under a file opened with one: a generated image's prompt (`text`) and the model that made it. */
export interface FileCaption {
  text: string;
  model?: string | null;
}

export type MediaKind = 'image' | 'video';

export interface MediaItem {
  /** One per file: the same file shown twice is one page. */
  key: string;
  name: string;
  /** Its path in the session's files; '' for a direct link. */
  path: string;
  /** A direct link, or a local file, when it has no path. */
  uri?: string;
  kind: MediaKind;
  /** A generated image's prompt and model, shown under its page. */
  caption?: FileCaption;
}

/** Image or video by its name; null for anything the full view does not page to (SVG reads as text on mobile). */
export function mediaKind(name: string): MediaKind | null {
  const type = getFilePreviewType(name);
  if (type === FilePreviewType.IMAGE) return 'image';
  return type === FilePreviewType.VIDEO ? 'video' : null;
}

/** `workspace/a.png`, `/workspace/a.png` and `a.png` name one file. */
const pathKey = (path: string) => path.trim().replace(/^\/?workspace\//, '');

/** One `show` output as a page of the full view; null when it is no image or video. */
export function mediaItem({ path = '', url = '' }: { path?: string; url?: string }): MediaItem | null {
  if (path) {
    const name = path.split('/').pop() || path;
    const kind = mediaKind(name);
    return kind && { key: pathKey(path), name, path, kind };
  }
  const uri = safeHttpUrl(url);
  if (!uri) return null;
  let name = '';
  try {
    name = decodeURIComponent(new URL(uri).pathname.split('/').pop() ?? '');
  } catch {
    return null;
  }
  const kind = mediaKind(name);
  return kind && { key: uri, name, path: '', uri, kind };
}

/** The page of `items` that shows `file`; -1 when none does. */
export function mediaIndex(items: readonly MediaItem[], file: { path: string; uri?: string }): number {
  return items.findIndex((item) => (file.uri ? item.uri === file.uri : !!item.path && pathKey(item.path) === pathKey(file.path)));
}

/** Each file once, in order. */
export function uniqueMedia(items: readonly (MediaItem | null)[]): MediaItem[] {
  const seen = new Set<string>();
  return items.filter((item): item is MediaItem => !!item && !seen.has(item.key) && !!seen.add(item.key));
}

/** The most tiles a gallery draws; the last one then counts the rest ("+3"). */
export const GALLERY_MAX_TILES = 6;
