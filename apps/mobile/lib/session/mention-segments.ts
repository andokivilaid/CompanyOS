/**
 * Mention and command chips in a sent user message — where they are and what
 * they say. A port of apps/web `features/session/mention-segments.ts` and the
 * text helpers of `features/session/mention-chip.tsx`, so both apps split a
 * message the same way. `components/session/mention-chip.tsx` owns how a chip
 * looks.
 */

export type MentionSegmentType = 'file' | 'agent' | 'session';

/** `file` | `agent` | `session` | `command`. */
export type ChipKind = MentionSegmentType | 'command';

export interface MentionSegment {
  text: string;
  /** Absent for a plain run of prose. */
  type?: MentionSegmentType;
}

/** A server-located mention as a half-open `[start, end)` range into the text. */
export interface MentionSourceRef {
  start: number;
  end: number;
  type: MentionSegmentType;
}

/** `/` for a slash command, `@` for every reference kind. */
export function chipPrefix(kind: string): string {
  return kind === 'command' ? '/' : '@';
}

/** The chip's visible text. */
export function chipText(kind: string, label: string): string {
  return `${chipPrefix(kind)}${label}`;
}

/** The chip's accessibility label. */
export function chipAccessibilityLabel(kind: string, label: string): string {
  return kind === 'command' ? `command: /${label}` : `${kind} mention: ${label}`;
}

/** `@` must open a token: start of text or after whitespace. */
const MENTION_REGEX = /(^|\s)@(\S+)/g;

/** Trailing punctuation belongs to the sentence: `@README.md,` ends at `md`. */
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', ')', ']', '}', "'", '"']);

/**
 * `token` without its trailing punctuation, read from the end. The regex
 * `/[.,;:!?)\]}'"]+$/` it replaces retried from every mark: `@` and 100,000
 * marks before a letter took 30 s.
 */
function trimTrailingPunctuation(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(token[end - 1])) end -= 1;
  return end === token.length ? token : token.slice(0, end);
}

/** The first of `ranges` (in order, apart) that ends after `start`. */
function firstEndingAfter(ranges: readonly MentionSourceRef[], start: number): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid].end > start) high = mid;
    else low = mid + 1;
  }
  return low;
}

/**
 * Taken ranges are kept in order and apart, so an overlap is one binary
 * search. A scan of all of them per mention was O(mentions²).
 */
function overlaps(ranges: readonly MentionSourceRef[], start: number, end: number): boolean {
  const at = firstEndingAfter(ranges, start);
  return at < ranges.length && ranges[at].start < end;
}

function take(ranges: MentionSourceRef[], range: MentionSourceRef): void {
  ranges.splice(firstEndingAfter(ranges, range.start), 0, range);
}

/** `ses_` ids are sessions, known agent names are agents, the rest are files. */
export function classifyMentionToken(
  token: string,
  agentNames: ReadonlySet<string>,
): MentionSegmentType {
  if (token.startsWith('ses_')) return 'session';
  if (agentNames.has(token)) return 'agent';
  return 'file';
}

/**
 * Split text into plain runs and mention runs: session titles first (they
 * contain spaces), then server-located refs, then a regex fill over whatever
 * range is still uncovered.
 */
export function buildMentionSegments({
  text,
  sourceRefs = [],
  sessionTitles = [],
  agentNames = [],
}: {
  text: string;
  sourceRefs?: readonly MentionSourceRef[];
  sessionTitles?: readonly string[];
  agentNames?: readonly string[];
}): MentionSegment[] {
  if (!text) return [];

  const ranges: MentionSourceRef[] = [];

  for (const title of sessionTitles) {
    if (!title) continue;
    const needle = `@${title}`;
    const idx = text.indexOf(needle);
    if (idx === -1) continue;
    if (overlaps(ranges, idx, idx + needle.length)) continue;
    take(ranges, { start: idx, end: idx + needle.length, type: 'session' });
  }

  for (const ref of sourceRefs) {
    if (ref.start >= ref.end) continue;
    if (ref.start < 0 || ref.end > text.length) continue;
    if (overlaps(ranges, ref.start, ref.end)) continue;
    take(ranges, ref);
  }
  // Regex mentions never overlap each other: each starts after the last one's
  // match. They are checked against the titles and refs only.
  const mentions: MentionSourceRef[] = [];

  const agentSet = new Set(agentNames);
  const regex = new RegExp(MENTION_REGEX.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const start = match.index + match[1].length;
    const token = trimTrailingPunctuation(match[2]);
    if (!token) continue;
    const end = start + 1 + token.length;
    if (overlaps(ranges, start, end)) continue;
    mentions.push({ start, end, type: classifyMentionToken(token, agentSet) });
  }
  for (const mention of mentions) ranges.push(mention);

  if (ranges.length === 0) return [{ text }];

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);

  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) segments.push({ text: text.slice(cursor, range.start) });
    segments.push({ text: text.slice(range.start, range.end), type: range.type });
    cursor = range.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) });
  return segments;
}

/**
 * The most of a sent prompt its bubble lays out. The bubble clamps to 200pt,
 * but React Native measures all of its text first: a 1 MB prompt froze the
 * thread. The whole prompt stays one tap away in the message sheet, and in
 * Copy and Edit.
 */
export const BUBBLE_PREVIEW_MAX_CHARS = 10_000;

/** `text` cut to `BUBBLE_PREVIEW_MAX_CHARS`, never inside a surrogate pair. */
export function bubblePreview(text: string): string {
  if (text.length <= BUBBLE_PREVIEW_MAX_CHARS) return text;
  let end = BUBBLE_PREVIEW_MAX_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}
