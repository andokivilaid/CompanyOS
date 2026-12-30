'use client';

import {
  isAppRouteUrl,
  parseLocalhostUrl,
  sessionLogShowGroupCall,
  type ToolCallBlock,
} from '@kortix/sdk';
import { safeHttpUrl } from '@kortix/shared';
import { GitPullRequestIcon } from '@phosphor-icons/react';

import { getFileCategory } from '../../files/viewer/preview-policy';
import { cn } from '../../lib/utils';
import { showFileTypeIcon } from '../../session/tool/shared/show-helpers';

/** One thing the Bot produced for the viewer: a workspace file, or a link that opens in a new tab. */
export type BotMediaItem =
  | { kind: 'file'; key: string; name: string; path: string; type: string; at: string }
  | { kind: 'link'; key: string; name: string; url: string; type: string; at: string };

interface ShownItem {
  status?: string;
  type?: string;
  title?: string;
  path?: string;
  url?: string;
}

const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;
const extensionOf = (path: string) => {
  const file = baseName(path);
  return file.includes('.') ? file.split('.').pop()!.toLowerCase() : '';
};

/** A URL a person can open in a new tab: http(s), and not a port inside the Bot's sandbox. */
function openableUrl(value: string | undefined): string | null {
  const url = safeHttpUrl(value);
  if (!url) return null;
  return parseLocalhostUrl(url) && !isAppRouteUrl(url) ? null : url;
}

/** A link that names a pull request or a merge request. */
const isPullRequest = (url: string) => /\/(pull|pulls|merge_requests)\/\d+/.test(url);

function fromShown(item: ShownItem, at: string): BotMediaItem | null {
  if (item.status && item.status !== 'ready') return null;
  const type = item.type || 'file';
  const title = item.title?.trim();
  if (item.path?.trim()) {
    const path = item.path.trim();
    return { kind: 'file', key: `file:${path}`, name: title || baseName(path), path, type, at };
  }
  const url = openableUrl(item.url);
  if (url) return { kind: 'link', key: `link:${url}`, name: title || url.replace(/^https?:\/\//, ''), url, type: 'url', at };
  // Inline content (text, code, a table) has no file or link to open again.
  return null;
}

/**
 * The files and links one run of `show` calls handed the person, in order, each
 * once: what the chat draws as result cards. Empty while the calls run, and for
 * inline content (text, a table), which has no file or link to open. Pure.
 */
export function shownResults(calls: readonly ToolCallBlock[], at: string): BotMediaItem[] {
  const done = calls.filter((call) => call.status !== 'error');
  if (done.length === 0) return [];
  const input = sessionLogShowGroupCall([...done]).input as { items?: ShownItem[] } | undefined;
  const seen = new Set<string>();
  const out: BotMediaItem[] = [];
  for (const shown of input?.items ?? []) {
    const item = fromShown(shown, at);
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

/** Files whose first lines say something at card size. An archive, video or audio file has none. */
const READS = /\.(md|mdx|txt|csv|tsv|xlsx?|docx?|pptx?|json|ya?ml|[jt]sx?|py|sql|css|sh)$/i;

/**
 * What a file's card draws in its frame: a `picture`, an `svg`, an `html`
 * page, the `page` it starts with (a PDF, Markdown, text, code, a sheet,
 * slides), or for a file with nothing to read its kind's `glyph`. Pure.
 */
export type ResultPreview = 'page' | 'picture' | 'svg' | 'html' | 'glyph';

export function resultPreview(path: string): ResultPreview {
  switch (getFileCategory(path)) {
    case 'html':
      return 'html';
    case 'pdf':
      return 'page';
    case 'image':
      // An SVG arrives as text: the viewer would draw its markup, so the card draws the picture itself.
      return extensionOf(path) === 'svg' ? 'svg' : 'picture';
    default:
      return READS.test(path) ? 'page' : 'glyph';
  }
}

/** Up to this many files each show as a card with a preview; more are one row each. */
export const FILE_CARDS_MAX = 6;

/** A file the chat draws as a picture in the message's gallery (`ImageGallery`). Pure. */
export const isPicture = (path: string): boolean => ['picture', 'svg'].includes(resultPreview(path));

/** How many blocks files take in a message: the pictures are one gallery, the file cards one group, and past {@link FILE_CARDS_MAX} each file is a row. Pure. */
export function fileParts(paths: readonly string[]): number {
  const once = [...new Set(paths)];
  const files = once.filter((path) => !isPicture(path)).length;
  return (files > FILE_CARDS_MAX ? files : Math.min(files, 1)) + (files < once.length ? 1 : 0);
}

/** What a page drawn from its text gets first in its head. */
const INERT_HEAD = '<base href="about:blank"><style>img:not([src^="data:"]):not([src*="://"]){visibility:hidden}</style>';

/**
 * An HTML page drawn from its text, ready for the chat card's frame. Nothing
 * serves its relative URLs, and resolved against this app they would fetch
 * app pages: a base that resolves nothing stops those fetches, and an image
 * with no source it can load keeps its box but draws no broken mark. A page
 * that sets its own base keeps it. Pure.
 */
export function inertHtmlPage(html: string): string {
  if (/<base\s[^>]*href\s*=/i.test(html)) return html;
  for (const tag of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const match = tag.exec(html);
    if (match) {
      const end = match.index + match[0].length;
      return html.slice(0, end) + INERT_HEAD + html.slice(end);
    }
  }
  return INERT_HEAD + html;
}

/** The glyph of a result: a pull request mark, or the file type's icon. */
export function shownResultGlyph(item: BotMediaItem, className = 'size-4') {
  return item.kind === 'link' && isPullRequest(item.url) ? (
    <GitPullRequestIcon className={cn(className, 'shrink-0')} />
  ) : (
    showFileTypeIcon(item.type, item.kind === 'file' ? item.path : undefined, className, item.kind === 'link' ? item.url : undefined)
  );
}
