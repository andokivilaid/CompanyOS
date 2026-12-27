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

/**
 * How a file shows in the chat. `page` (a PDF), `picture`, `svg` and `html`
 * are a small preview card; `tile` is one row with the file's icon and name,
 * for everything that does not read at that size: Markdown, text, code, a
 * sheet, slides, an archive, video, audio, an unknown kind. Pure.
 */
export type ResultPreview = 'page' | 'picture' | 'svg' | 'html' | 'tile';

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
      return 'tile';
  }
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
