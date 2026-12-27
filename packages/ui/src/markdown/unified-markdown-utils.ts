import { normalizeSlackLinks } from './slack-links';
import { holdPendingSetupLink } from './setup-links/util';
import { stripKortixSystemTags } from '../internal/lib/utils/kortix-system-tags';
import { looksLikeFilePath as sharedLooksLikeFilePath } from '../internal/lib/utils/path-detection';
import { autoLinkUrls } from '@kortix/shared';
import { hasReferenceDefinitionOutsideFences, prepareMarkdownForMath } from '@kortix/shared/markdown-math';

// Pure, deterministic helpers used by the unified markdown renderer. Extracted
// so they can be unit-tested without pulling in React / Shiki / Streamdown.

/**
 * The text Streamdown parses: KaTeX delimiters normalised, system tags removed,
 * bare URLs linked. Currency escaping skips code, so a fence (a generative UI
 * block's `"$10"`, a shell `$1`) reaches its renderer as written.
 *
 * While the message streams, a setup link whose URL is still arriving is held
 * as a pending card first (`holdPendingSetupLink`), so the reader never sees
 * its raw `[label](` or a card built from a partial token. Settled text is
 * never held.
 */
export function prepareMarkdownSource(content: string, isStreaming: boolean): string {
  const prepared = stripKortixSystemTags(prepareMarkdownForMath(content));
  return normalizeSlackLinks(autoLinkUrls(isStreaming ? holdPendingSetupLink(prepared) : prepared));
}

/** A reference-style link target: `[label]: destination`, up to three spaces in. */
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]{1,999}\]:[ \t]*\S/m;
/** A non-footnote link reference definition: `[label]: destination` (excludes GFM `[^id]:`). */
const NON_FOOTNOTE_LINK_DEF_LINE = /^ {0,3}\[(?!\^)[^\]\n]{1,999}\]:[ \t]*\S/;
/** A GFM footnote definition: `[^label]: body`, up to three spaces in. */
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^[^\]\n]{1,999}\]:[ \t]*\S/m;

/**
 * Does this markdown define a reference-style link target (`[1]: https://…`)?
 *
 * A definition inside a fence or display math is code the message shows, not a
 * target (`hasReferenceDefinitionOutsideFences`).
 */
export function hasLinkReferenceDefinition(markdown: string): boolean {
  return hasReferenceDefinitionOutsideFences(markdown, LINK_REFERENCE_DEFINITION);
}

/** Does this markdown define a GFM footnote (`[^1]: …`) outside fences/math? */
export function hasFootnoteDefinition(markdown: string): boolean {
  return hasReferenceDefinitionOutsideFences(markdown, FOOTNOTE_DEFINITION);
}

/**
 * Extracts all non-footnote link reference definition lines (`[id]: url`) that
 * sit outside fenced code blocks and `$$` display math blocks. Used to attach
 * definitions to blocks containing `[` without collapsing the entire document
 * into a single unmemoized block.
 */
export function extractLinkReferenceDefinitions(markdown: string): string {
  const lines = markdown.split('\n');
  const defs: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;
  let inMath = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (fenceChar) {
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count++;
      if (count >= fenceLen && trimmed.slice(count).trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      let count = 0;
      while (count < trimmed.length && trimmed[count] === ch) count++;
      // Inline backtick code spans on a single line are not fenced blocks.
      if (ch === '`' && trimmed.indexOf('`', count) !== -1) {
        // Not a fence opener.
      } else {
        fenceChar = ch;
        fenceLen = count;
        continue;
      }
    }
    if (line.trim() === '$$') {
      inMath = !inMath;
      continue;
    }
    if (!inMath && NON_FOOTNOTE_LINK_DEF_LINE.test(line)) {
      defs.push(line);
    }
  }
  return defs.join('\n');
}

const LIST_MARKER_START_RE = /^(?:[-*+]|\d{1,9}[.)])[ \t]/;
const SYSTEM_TAG_OPEN_RE = /<(?:system-reminder|kortix_[a-z0-9_-]+|workflow_result)\b[^>]*>/gi;
const SYSTEM_TAG_CLOSE_RE = /<\/(?:system-reminder|kortix_[a-z0-9_-]+|workflow_result)>/gi;
const HTML_BLOCK_TAG_RE =
  /<(\/?)(details|div|table|pre|section|article|aside|header|footer|main|nav|figure|blockquote)\b([^>]*)>/gi;

/** Remove inline backtick code spans so literal tags or `\[` in prose do not affect block tracking. */
function stripInlineCodeSpans(line: string): string {
  if (!line.includes('`')) return line;
  return line.replace(/(`+)([\s\S]*?)\1/g, '');
}

/** Update open LaTeX `\[` / `\]` display-math depth across one line, skipping escaped `\\`. */
function updateLatexBracketDepth(line: string, depth: number): number {
  if (!line.includes('\\')) return depth;
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] !== '\\') continue;
    const next = line[i + 1];
    if (next === '[') {
      depth++;
      i++;
    } else if (next === ']') {
      if (depth > 0) depth--;
      i++;
    } else if (next === '\\') {
      i++;
    }
  }
  return depth;
}

/**
 * Finds the furthest safe `\n\n` split point `>= startOffset` in `markdown`
 * where everything before the split is settled top-level markdown (all code
 * fences, `$$` / `\[...\]` math blocks, multi-line HTML block containers, and
 * Kortix system tags closed, and the following block starts at column 0 without
 * continuing a list, blockquote, table, or reference definition).
 *
 * Assumes `startOffset` is itself a clean boundary (0 or a previous return
 * value), so scanning forward on each streaming tick is O(delta).
 */
export function findSettledStreamingSplit(markdown: string, startOffset = 0): number {
  const len = markdown.length;
  if (len <= startOffset + 2) return startOffset;

  let fenceChar = '';
  let fenceLen = 0;
  let inMath = false;
  let latexBracketDepth = 0;
  let openSystemTags = 0;
  const openHtmlBlocks: string[] = [];
  let lastSafeCut = startOffset;
  let pos = startOffset;

  while (pos < len) {
    const nl = markdown.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    const line = markdown.slice(pos, lineEnd);
    const trimmed = line.trimStart();
    const trimmedFull = trimmed.trimEnd();

    if (fenceChar) {
      let count = 0;
      while (count < trimmed.length && trimmed[count] === fenceChar) count++;
      if (count >= fenceLen && trimmed.slice(count).trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
    } else if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      let count = 0;
      while (count < trimmed.length && trimmed[count] === ch) count++;
      if (!(ch === '`' && trimmed.indexOf('`', count) !== -1)) {
        fenceChar = ch;
        fenceLen = count;
      }
    } else if (trimmedFull === '$$') {
      inMath = !inMath;
    } else if (!inMath) {
      const scannable = stripInlineCodeSpans(line);
      latexBracketDepth = updateLatexBracketDepth(scannable, latexBracketDepth);

      if (latexBracketDepth === 0 && scannable.includes('<')) {
        SYSTEM_TAG_OPEN_RE.lastIndex = 0;
        while (SYSTEM_TAG_OPEN_RE.exec(scannable) !== null) openSystemTags++;
        SYSTEM_TAG_CLOSE_RE.lastIndex = 0;
        while (SYSTEM_TAG_CLOSE_RE.exec(scannable) !== null) {
          if (openSystemTags > 0) openSystemTags--;
        }

        HTML_BLOCK_TAG_RE.lastIndex = 0;
        let htmlMatch: RegExpExecArray | null;
        while ((htmlMatch = HTML_BLOCK_TAG_RE.exec(scannable)) !== null) {
          const isClosing = htmlMatch[1] === '/';
          const tagName = htmlMatch[2].toLowerCase();
          const attrs = htmlMatch[3];
          if (isClosing) {
            const idx = openHtmlBlocks.lastIndexOf(tagName);
            if (idx !== -1) openHtmlBlocks.splice(idx, 1);
          } else if (!/\/\s*$/.test(attrs)) {
            openHtmlBlocks.push(tagName);
          }
        }
      }

      // Blank line outside fences/math/HTML blocks/system tags: candidate boundary
      // if the next non-empty line starts a clean, non-continuing top-level block.
      if (
        trimmedFull.length === 0 &&
        latexBracketDepth === 0 &&
        openSystemTags === 0 &&
        openHtmlBlocks.length === 0 &&
        nl !== -1
      ) {
        let nextPos = nl + 1;
        while (nextPos < len) {
          const peekNl = markdown.indexOf('\n', nextPos);
          const peekLine = markdown.slice(nextPos, peekNl === -1 ? len : peekNl);
          if (peekLine.trim().length === 0) {
            if (peekNl === -1) {
              nextPos = len;
              break;
            }
            nextPos = peekNl + 1;
          } else {
            break;
          }
        }
        if (nextPos < len) {
          const nextNl = markdown.indexOf('\n', nextPos);
          const nextLine = markdown.slice(nextPos, nextNl === -1 ? len : nextNl);
          const firstChar = nextLine[0];
          const isIndented = firstChar === ' ' || firstChar === '\t';
          const isContinuationRisk =
            isIndented ||
            firstChar === '>' ||
            firstChar === '|' ||
            firstChar === '<' ||
            firstChar === '[' ||
            LIST_MARKER_START_RE.test(nextLine);
          if (!isContinuationRisk) {
            lastSafeCut = nextPos;
          }
        }
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  return lastSafeCut;
}

/**
 * Is this href Streamdown's stand-in for a URL that has not arrived yet?
 *
 * While a message streams, Streamdown's `remend` closes a half-written link as
 * `[label](streamdown:incomplete-link)` so the label renders before the URL is
 * complete. That href is not a destination. It must never become an anchor.
 */
export function isStreamingLinkPlaceholder(href: string | undefined): boolean {
  return !!href && /^streamdown:/i.test(href);
}

/** Same-origin link? Internal links route through next/link; the rest open externally. */
export function isInternalUrl(href: string | undefined): boolean {
  if (!href) return false;
  if (href.startsWith('http://') || href.startsWith('https://')) return false;
  if (href.includes('://')) return false;
  return href.startsWith('/') || href.startsWith('#');
}

/** Base for resolving a relative image URL when there is no window (server render, tests). */
const NO_WINDOW_PAGE_URL = 'https://page.invalid/';

/**
 * The host a markdown image would be fetched from, when that host is not this
 * app. `null` for a same-origin or relative source, for `data:` and `blob:`,
 * and for a source the sandbox proxy rewrote (`proxiedSrc !== src`): that is
 * the session's own file served through the API, not a third party.
 *
 * The URL is resolved against the page exactly as the browser will fetch it,
 * so protocol-relative (`//host`), backslash (`\\host`), padded and
 * mixed-case forms are classified by where they actually point. Anything that
 * resolves off this origin is remote; a source that does not parse is too.
 */
export function remoteImageHost(src: string, proxiedSrc: string = src): string | null {
  if (proxiedSrc !== src) return null;
  const page = typeof window !== 'undefined' ? window.location.href : NO_WINDOW_PAGE_URL;
  let url: URL;
  try {
    url = new URL(src, page);
  } catch {
    return src.trim().slice(0, 64) || null;
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:') return null;
  if (url.origin === new URL(page).origin) return null;
  return url.host || url.protocol;
}

/**
 * Can this href be handed to `next/link` without crashing the prefetch path?
 *
 * Next.js' app-router `createPrefetchURL` (in `app-router.tsx`) does
 * `new URL(addBasePath(href), window.location.href)` and, on failure, throws
 * `Cannot prefetch '<href>' because it cannot be converted to a URL.` — which
 * fires whenever a `<Link>` carrying a malformed absolute href scrolls into
 * view (segment-cache `pingVisibleLinks`). A valid external URL is fine
 * (`isExternalURL` short-circuits prefetch); only URLs that fail `new URL()`
 * blow up, e.g. `http://:` (an empty host/port template like
 * `http://${HOST}:${PORT}` that leaked unsubstituted from content).
 *
 * Internal (`/`, `#`, `?`) and bare-relative hrefs are always safe. We only
 * reject protocol-prefixed hrefs that don't parse, so the renderer can fall
 * back to a plain `<a>` and never feed garbage to `next/link`.
 */
export function isLinkSafeHref(href: string | undefined): boolean {
  if (!href) return false;
  // Root-relative, hash, and query links are always safe for next/link.
  if (href.startsWith('/') || href.startsWith('#') || href.startsWith('?')) {
    return true;
  }
  // Protocol-prefixed URLs must parse, or next/link's prefetch throws on
  // `new URL()` failure when the link enters the viewport.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(href)) {
    try {
      new URL(href);
      return true;
    } catch {
      return false;
    }
  }
  // Bare-relative paths are resolved against the current URL by next/link —
  // `new URL(..., window.location.href)` always succeeds for them.
  return true;
}

/**
 * The app path of an absolute URL on this page's own origin
 * (`https://kortix.com/workspaces/…` on kortix.com → `/workspaces/…`), or
 * `null` for any other href. Agents write full URLs; a click on one is an
 * in-app navigation, not a page load.
 */
export function sameOriginAppPath(href: string | undefined): string | null {
  if (!href || typeof window === 'undefined' || !/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.origin !== window.location.origin) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

/** Route only trusted app paths through Next.js Link and its prefetcher. */
export function shouldUseNextLink(href: string | undefined): boolean {
  return isInternalUrl(href) && isLinkSafeHref(href);
}

export { LANGUAGE_ALIASES, normalizeLanguage, languageLabel } from '@kortix/shared/code-language';

const FILE_EXTENSION_RE = /\.\w{1,10}$/;
const COMMON_NON_FILES = new Set(['e.g.', 'i.e.', 'etc.', 'vs.', 'v1.', 'v2.']);

/** Does this inline-code text look like a clickable URL? */
export function looksLikeUrl(text: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text);
}

/** Does this inline-code text look like a file path we can open in a preview? */
export function looksLikeFilePath(text: string): boolean {
  if (!text || text.length < 3 || text.length > 300) return false;
  if (text.includes(' ') || text.includes('\n')) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false;
  if (COMMON_NON_FILES.has(text.toLowerCase())) return false;
  if (!text.includes('/')) return false;
  if (FILE_EXTENSION_RE.test(text)) return true;
  return sharedLooksLikeFilePath(text);
}
