/**
 * URL Auto-linking Utility
 *
 * Detects plain URLs (with or without protocol) and converts them to markdown links.
 * Handles patterns like:
 * - github.com/kubet/mk-blog
 * - https://github.com/kubet/mk-blog
 * - www.example.com
 * - example.com/path
 *
 * Safely skips content that is already inside:
 * - Markdown links: [text](url) — neither the text nor the url part
 * - Link reference definitions: [label]: url
 * - A link still being written at the end of streaming text: [text](url…
 * - Code blocks: ```...```
 * - Inline code: `...`
 * - LaTeX inline math: $...$ (currency like $4M is escaped before parsing)
 * - LaTeX block math: $$...$$
 */

// Bounded quantifiers everywhere: unbounded `+`/`*` runs on user-controlled chat
// content are polynomial-ReDoS bait (long runs that never reach `@`/TLD backtrack
// across every start index). RFC caps — local-part ≤64, domain ≤255, TLD ≤24 —
// keep every match attempt constant-work, so the whole scan stays linear.
// Anchored sticky (`/y`) patterns are only ever invoked at SIMD `indexOf` anchors.
const EMAIL_STICKY = /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,24}/y;

// No lookbehind anywhere in this file: a regex literal with (?<!…) is a
// parse-time SyntaxError on Safari <16.4 and kills every chunk importing this
// module (chat, public share page). The old (?<![/@]) guard on the bare-domain
// alternative is enforced imperatively in autoLinkUrls via a prev-char check.
//
// A bare-domain label is `[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.`: its class has no
// `.`, so each label's extent is forced. The old label,
// `[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?`, let the loop and its last
// character split a run many ways, inside an optional group inside `{1,64}`.
// Hermes (the mobile engine) backtracked through every split: 14 s and then
// `RangeError: Maximum regex stack depth reached` on one 3.8k-character
// agent reply, which froze the app (V8 never showed it). "A label does not
// end in `-`" is checked after the match (LABEL_ENDS_IN_HYPHEN).
const URL_STICKY =
  /(?:https?:\/\/(?:www\.)?|www\.)[-a-zA-Z0-9@:%._+~#=]{1,256}(?:\.[a-zA-Z0-9()]{1,6}){1,64}\b(?:[-a-zA-Z0-9()@:%_+.~#?&/=]*)|(?:[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.){1,64}(?:com|org|net|io|dev|app|ai|co|uk|de|fr|it|es|jp|cn|in|br|au|ca|us|gov|edu|xyz|info|tech|online|site|me|cc|ws|name|mobi|tv|biz|us|eu|academy|agency|blog|chat|cloud|digital|email|finance|global|health|legal|media|money|news|page|shop|store|studio|ventures|vc|world)\b(?:\/[-a-zA-Z0-9()@:%_+.~#?&/=]*)?/y;

/** Exact lowercase bare-domain TLD set from `URL_STICKY` for SIMD `.` anchoring. */
const BARE_TLDS = new Set([
  'com', 'org', 'net', 'io', 'dev', 'app', 'ai', 'co', 'uk', 'de', 'fr', 'it', 'es', 'jp',
  'cn', 'in', 'br', 'au', 'ca', 'us', 'gov', 'edu', 'xyz', 'info', 'tech', 'online', 'site',
  'me', 'cc', 'ws', 'name', 'mobi', 'tv', 'biz', 'eu', 'academy', 'agency', 'blog', 'chat',
  'cloud', 'digital', 'email', 'finance', 'global', 'health', 'legal', 'media', 'money',
  'news', 'page', 'shop', 'store', 'studio', 'ventures', 'vc', 'world',
]);
const MAX_BARE_TLD_LEN = 8; // 'ventures'

/** A full stop, colon or question mark after a URL ends the sentence, not the address. */
function withoutSentenceEnd(url: string): string {
  let end = url.length;
  while (end > 0 && '.:?'.includes(url[end - 1]!)) end--;
  return url.slice(0, end);
}

/** A bare-domain host with a label that ends in `-` (`foo-.com`) is not a host. */
const LABEL_ENDS_IN_HYPHEN = /-\./;
const PROTOCOL_OR_WWW_PREFIX = /^(?:https?:\/\/|www\.)/i;
const FENCE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const BLOCK_MATH_RE = /\$\$[\s\S]*?\$\$/g;
const DEFINITION_RE = /^ {0,3}\[[^\]\n]{1,999}\]:[^\n]*/gm;

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isHostChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 45
  );
}

function isWordChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function isEmailLocalChar(code: number): boolean {
  return isWordChar(code) || code === 46 || code === 37 || code === 43 || code === 45;
}

/**
 * Find the next `.` at or after `from` that immediately precedes a lowercase TLD
 * in `BARE_TLDS` at a word boundary and follows a host char. Uses native `indexOf`
 * so plain prose with sentence periods skips in ~0.01ms.
 */
function findNextBareTldDot(text: string, from: number): number {
  const len = text.length;
  let dot = text.indexOf('.', from < 1 ? 1 : from);
  while (dot !== -1 && dot + 2 < len) {
    if (isAsciiLower(text.charCodeAt(dot + 1)) && isHostChar(text.charCodeAt(dot - 1))) {
      let end = dot + 2;
      const maxEnd = dot + 2 + MAX_BARE_TLD_LEN < len ? dot + 2 + MAX_BARE_TLD_LEN : len;
      while (end < maxEnd && isAsciiLower(text.charCodeAt(end))) {
        end++;
      }
      const tldLen = end - dot - 1;
      if (
        tldLen >= 2 &&
        tldLen <= MAX_BARE_TLD_LEN &&
        (end === len || !isWordChar(text.charCodeAt(end))) &&
        BARE_TLDS.has(text.slice(dot + 1, end))
      ) {
        return dot;
      }
    }
    dot = text.indexOf('.', dot + 1);
  }
  return -1;
}

/**
 * Walk back from a bare-TLD `dot` over up to 64 valid `[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.`
 * host labels, bounded by `minBound`. Returns `-1` if no valid label precedes `dot`.
 */
function bareDomainStartBeforeDot(text: string, dot: number, minBound: number): number {
  let labelEnd = dot;
  let bestStart = -1;
  for (let labels = 0; labels < 64; labels++) {
    const limit = labelEnd - 63 > minBound ? labelEnd - 63 : minBound;
    let i = labelEnd;
    while (i > limit && isHostChar(text.charCodeAt(i - 1))) {
      i--;
    }
    let start = i;
    while (start < labelEnd && text.charCodeAt(start) === 45) {
      start++;
    }
    if (start === labelEnd) break;
    bestStart = start;
    if (start !== i) break;
    if (start > minBound && isHostChar(text.charCodeAt(start - 1))) break;
    if (start <= minBound + 1 || text.charCodeAt(start - 1) !== 46) break;
    labelEnd = start - 1;
  }
  return bestStart;
}

/**
 * Character scan for unescaped `$…$` inline-math spans (interior non-empty,
 * single-line, `\$` never opens or closes). Replaces the previous
 * `/(?<!\\)\$[^$\n]+(?<!\\)\$/g` regex — see the no-lookbehind note above.
 */
function pushInlineMathRanges(text: string, ranges: Array<[number, number]>): void {
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') {
      start = -1;
      continue;
    }
    if (ch !== '$') continue;
    if (i > 0 && text[i - 1] === '\\') continue;
    if (start === -1) start = i;
    else if (i - start > 1) {
      ranges.push([start, i]);
      start = -1;
    } else {
      start = i;
    }
  }
}

/**
 * Next index of `needle` at or after `from`, reusing the previous answer while
 * it is still ahead. Each start of a scan below asks for the same next `]`,
 * `)` or `>`; a fresh `indexOf` per start walks the rest of the text every
 * time, which is quadratic on a long run of `[` or `<`.
 */
function nextIndexer(text: string, needle: string): (from: number) => number {
  let cached = -2;
  return (from) => {
    if (cached === -1 || cached >= from) return cached;
    cached = text.indexOf(needle, from);
    return cached;
  };
}

/**
 * Character scan for `[text](url)` — the old
 * `/\[([^\]]{0,4096})\]\(([^)]{0,8192})\)/g`, whose bounded classes still
 * rescanned up to 4096 / 8192 characters from every `[` of a run: 0.8 s on
 * 50k `[` under Hermes. Same matches: the label ends at the first `]` (≤ 4096
 * characters away), `(` follows, the destination ends at the first `)` (≤ 8192
 * away).
 */
function pushMarkdownLinkRanges(text: string, ranges: Array<[number, number]>): void {
  const nextClose = nextIndexer(text, ']');
  const nextParen = nextIndexer(text, ')');
  let i = text.indexOf('[');
  while (i !== -1) {
    const close = nextClose(i + 1);
    if (close === -1) return;
    if (close - i - 1 <= 4096 && text[close + 1] === '(') {
      const end = nextParen(close + 2);
      if (end === -1) return;
      if (end - close - 2 <= 8192) {
        ranges.push([i, end]);
        i = text.indexOf('[', end + 1);
        continue;
      }
    }
    i = text.indexOf('[', i + 1);
  }
}

/**
 * Character scan for `<https://…>`, `<http://…>` and `<mailto:…>` — the old
 * `/<(?:https?:\/\/|mailto:)[^>\n]{1,8192}>/g`, which rescanned up to 8192
 * characters from every `<` of a run (0.5 s on 15k `<http://` under Hermes).
 */
function pushAngleLinkRanges(text: string, ranges: Array<[number, number]>): void {
  const nextGt = nextIndexer(text, '>');
  const nextNewline = nextIndexer(text, '\n');
  let i = text.indexOf('<');
  while (i !== -1) {
    const bodyStart = angleLinkBodyStart(text, i);
    if (bodyStart !== -1) {
      const end = nextGt(bodyStart);
      if (end === -1) return;
      const newline = nextNewline(bodyStart);
      if (end - bodyStart >= 1 && end - bodyStart <= 8192 && (newline === -1 || newline > end)) {
        ranges.push([i, end]);
        i = text.indexOf('<', end + 1);
        continue;
      }
    }
    i = text.indexOf('<', i + 1);
  }
}

function angleLinkBodyStart(text: string, i: number): number {
  for (const prefix of ['<https://', '<http://', '<mailto:']) {
    if (text.startsWith(prefix, i)) return i + prefix.length;
  }
  return -1;
}

/**
 * Checks if a given character index inside `text` is within a "protected" zone —
 * i.e. already inside a markdown link, code span, code block, or LaTeX math.
 *
 * Returns a Set of all character indices that are inside protected zones.
 */
function buildProtectedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let m: RegExpExecArray | null;

  // ── Fenced code blocks  ```...```  and Inline code  `...` ───────────────
  if (text.includes('`')) {
    if (text.includes('```')) {
      FENCE_RE.lastIndex = 0;
      while ((m = FENCE_RE.exec(text)) !== null) {
        ranges.push([m.index, m.index + m[0].length - 1]);
      }
    }
    INLINE_CODE_RE.lastIndex = 0;
    while ((m = INLINE_CODE_RE.exec(text)) !== null) {
      ranges.push([m.index, m.index + m[0].length - 1]);
    }
  }

  // ── Block math  $$...$$  and Inline math  $...$ ─────────────────────────
  if (text.includes('$')) {
    if (text.includes('$$')) {
      BLOCK_MATH_RE.lastIndex = 0;
      while ((m = BLOCK_MATH_RE.exec(text)) !== null) {
        ranges.push([m.index, m.index + m[0].length - 1]);
      }
    }
    pushInlineMathRanges(text, ranges);
  }

  // ── Markdown links  [text](url), definitions  [label]: url, open links ──
  if (text.includes('[')) {
    // Protect BOTH the link-text part AND the url part so we never re-process them.
    pushMarkdownLinkRanges(text, ranges);

    // The target of every `[text][label]`. Wrapping its URL corrupts the
    // definition, and each reference then renders as `text [blocked]`. Up to
    // three spaces of indent, as in CommonMark; four makes an indented code block.
    if (text.includes(']:')) {
      DEFINITION_RE.lastIndex = 0;
      while ((m = DEFINITION_RE.exec(text)) !== null) {
        ranges.push([m.index, m.index + m[0].length - 1]);
      }
    }

    // A link still being written at the very end  [text](url…
    const openLink = openMarkdownLinkAtEnd(text);
    if (openLink) ranges.push([openLink.start, text.length - 1]);
  }

  // ── Bare markdown link references  <url> ────────────────────────────────
  if (text.includes('<')) {
    pushAngleLinkRanges(text, ranges);
  }

  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const curr = ranges[i];
    const prev = merged[merged.length - 1];
    if (curr[0] <= prev[1] + 1) {
      if (curr[1] > prev[1]) prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/** A markdown link the text ends inside of. See `openMarkdownLinkAtEnd`. */
export interface OpenMarkdownLink {
  /** Index of the `[` that opens the link. */
  start: number;
  /** The label so far: up to `]`, or to the end while the label is still open. */
  label: string;
  /** The destination so far, or `null` while the label is still open. */
  destination: string | null;
}

/**
 * The markdown link left open at the very end of the text, or null.
 *
 * Only streaming text ends inside a link: `[label` with no `]` yet, or
 * `[label](https://…` with no `)` yet. Linkifying the half-written URL there
 * wraps it in a second link — `[label]([https://…](https://…)` — so the reader
 * sees a raw `[label](` until the closing paren arrives. `autoLinkUrls` leaves
 * it as written and Streamdown's remend closes it for display; the web renderer
 * also reads it to show a setup link as a pending card while it arrives.
 *
 * Only the last line counts, so a stray `[` earlier in the text is never open.
 * Plain index scans, not a `$`-anchored regex: that backtracks quadratically on
 * a run of `[` followed by a newline.
 */
export function openMarkdownLinkAtEnd(text: string): OpenMarkdownLink | null {
  const lineStart = text.lastIndexOf('\n') + 1;

  // Destination still open: the last `](` on the line, with no `)` after it.
  const destination = text.lastIndexOf('](');
  if (destination >= lineStart && text.indexOf(')', destination + 2) === -1) {
    const start = text.lastIndexOf('[', destination);
    if (start >= lineStart) {
      return {
        start,
        label: text.slice(start + 1, destination),
        destination: text.slice(destination + 2),
      };
    }
  }

  // Label still open: the last `[` on the line, with no `]` after it.
  const start = text.lastIndexOf('[');
  if (start >= lineStart && text.indexOf(']', start + 1) === -1) {
    return { start, label: text.slice(start + 1), destination: null };
  }

  return null;
}

function isInProtectedRange(
  index: number,
  length: number,
  ranges: Array<[number, number]>,
): boolean {
  if (ranges.length === 0) return false;
  const end = index + length - 1;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, rangeEnd] = ranges[mid];
    if (end < start) {
      hi = mid - 1;
    } else if (index > rangeEnd) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Auto-links plain URLs and emails in text by converting them to markdown links.
 * Already-linked content is never double-wrapped.
 */
export function autoLinkUrls(text: string): string {
  if (!text || typeof text !== 'string') return text;

  // Fast-path: SIMD indexOf checks for every possible email/URL anchor.
  // Plain English prose (even with sentence periods) returns immediately with
  // zero regex executions and zero buildProtectedRanges passes.
  const hasAt = text.includes('@');
  let nextHttp = text.indexOf('http://');
  let nextHttps = text.indexOf('https://');
  let nextWww = text.indexOf('www.');
  let bareDot = findNextBareTldDot(text, 0);
  if (!hasAt && nextHttp === -1 && nextHttps === -1 && nextWww === -1 && bareDot === -1) {
    return text;
  }

  // Build protected ranges from the ORIGINAL text before any mutation.
  const ranges = buildProtectedRanges(text);

  // Collect replacements: [index, length, replacement]
  // We process emails first, then URLs, collecting all non-overlapping matches.
  const replacements: Array<{ index: number; length: number; replacement: string }> = [];
  const emailRanges: Array<[number, number]> = [];

  // ── Emails (anchored on '@') ─────────────────────────────────────────────
  if (hasAt) {
    let emailCursor = 0;
    let at = text.indexOf('@', 0);
    while (at !== -1) {
      const minStart = at - 64 > emailCursor ? at - 64 : emailCursor;
      let start = at;
      while (start > minStart && isEmailLocalChar(text.charCodeAt(start - 1))) {
        start--;
      }
      if (start < at) {
        EMAIL_STICKY.lastIndex = start;
        const emailMatch = EMAIL_STICKY.exec(text);
        if (emailMatch !== null) {
          const email = emailMatch[0];
          emailCursor = start + email.length;
          if (!isInProtectedRange(start, email.length, ranges)) {
            emailRanges.push([start, start + email.length - 1]);
            replacements.push({
              index: start,
              length: email.length,
              replacement: `[${email}](mailto:${email})`,
            });
          }
          at = text.indexOf('@', emailCursor);
          continue;
        }
      }
      at = text.indexOf('@', at + 1);
    }
  }

  // ── URLs (anchored on earliest of http://, https://, www., bare TLD) ────
  if (nextHttp !== -1 || nextHttps !== -1 || nextWww !== -1 || bareDot !== -1) {
    let urlCursor = 0;
    let bareStart = -1;
    while (true) {
      if (nextHttp !== -1 && nextHttp < urlCursor) {
        nextHttp = text.indexOf('http://', urlCursor);
      }
      if (nextHttps !== -1 && nextHttps < urlCursor) {
        nextHttps = text.indexOf('https://', urlCursor);
      }
      if (nextWww !== -1 && nextWww < urlCursor) {
        nextWww = text.indexOf('www.', urlCursor);
      }
      if (bareDot !== -1 && (bareDot <= urlCursor || bareStart < urlCursor)) {
        if (bareDot <= urlCursor) {
          bareDot = findNextBareTldDot(text, urlCursor + 1);
        }
        bareStart = -1;
        while (bareDot !== -1) {
          bareStart = bareDomainStartBeforeDot(text, bareDot, urlCursor);
          if (bareStart !== -1) break;
          bareDot = findNextBareTldDot(text, bareDot + 1);
        }
      }

      let pos = -1;
      if (nextHttp !== -1 && (pos === -1 || nextHttp < pos)) pos = nextHttp;
      if (nextHttps !== -1 && (pos === -1 || nextHttps < pos)) pos = nextHttps;
      if (nextWww !== -1 && (pos === -1 || nextWww < pos)) pos = nextWww;
      if (bareStart !== -1 && (pos === -1 || bareStart < pos)) pos = bareStart;
      if (pos === -1) break;

      URL_STICKY.lastIndex = pos;
      const urlMatch = URL_STICKY.exec(text);
      if (urlMatch !== null) {
        const url = withoutSentenceEnd(urlMatch[0]);
        urlCursor = pos + url.length;
        // Bare-domain matches (no protocol/www) directly after '/' or '@' are file
        // paths or email tails, not links — the old (?<![/@]) lookbehind, applied here.
        const isBareDomain = !PROTOCOL_OR_WWW_PREFIX.test(url);
        if (isBareDomain && pos > 0 && (text[pos - 1] === '/' || text[pos - 1] === '@')) continue;
        if (isBareDomain && LABEL_ENDS_IN_HYPHEN.test(url.split('/', 1)[0])) continue;
        // Skip if overlaps a protected range or an already-claimed email
        if (isInProtectedRange(pos, url.length, ranges)) continue;
        if (isInProtectedRange(pos, url.length, emailRanges)) continue;

        let href = url;
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
          href = `https://${url}`;
        }

        replacements.push({ index: pos, length: url.length, replacement: `[${url}](${href})` });
      } else {
        if (nextHttp === pos) nextHttp = text.indexOf('http://', pos + 7);
        if (nextHttps === pos) nextHttps = text.indexOf('https://', pos + 8);
        if (nextWww === pos) nextWww = text.indexOf('www.', pos + 4);
        if (bareStart === pos) {
          bareDot = findNextBareTldDot(text, bareDot + 1);
          bareStart = -1;
        }
      }
    }
  }

  if (replacements.length === 0) return text;

  // Apply in forward order with chunk array join to avoid O(K * N) string copies.
  replacements.sort((a, b) => a.index - b.index);
  const parts: string[] = [];
  let cursor = 0;
  for (const { index, length, replacement } of replacements) {
    if (index > cursor) parts.push(text.slice(cursor, index));
    parts.push(replacement);
    cursor = index + length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join('');
}
