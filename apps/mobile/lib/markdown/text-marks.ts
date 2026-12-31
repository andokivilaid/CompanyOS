/**
 * One block of markdown as the plain text a reader sees, and what is drawn on
 * top of it: the streaming fade (`reveal-fade.ts`) and Find in chat's matches.
 * Both are ranges over that text, so they cross bold, links and code without
 * caring where a span starts.
 */
import { rampAlpha, type RevealRamp } from './reveal-fade';

export interface TextNode {
  type: string;
  content?: string;
  children: TextNode[];
  /** Index of the node's first character in its block's text. */
  textStart?: number;
  /** Characters from there to the end of the block. */
  textFromEnd?: number;
  /** Inline text followed at once by a chip (code, a key, a highlight). */
  chipNext?: boolean;
}

const LEAF = new Set(['text', 'code_inline', 'kbd', 'sub', 'sup', 'fence', 'code_block']);
const CHIP = new Set(['code_inline', 'kbd', 'mark']);
const INLINE = new Set(['textgroup', 'inline', 'span', 'strong', 'em', 's', 'u', 'mark', 'link']);

/**
 * The visible text of `nodes`; also stamps every node with its place in it.
 * `drawn` marks a node that renders as a picture (a diagram, a formula).
 */
export function annotateText<N extends TextNode>(nodes: readonly N[], drawn?: (node: N) => boolean): string {
  let text = '';
  const seen: TextNode[] = [];
  let before: TextNode | null = null;
  const walk = (node: TextNode) => {
    if (drawn?.(node as N)) {
      node.textStart = text.length;
      seen.push(node);
      return;
    }
    const inline = INLINE.has(node.type);
    const leaf = LEAF.has(node.type);
    const isBreak = node.type === 'softbreak' || node.type === 'hardbreak';
    if (before && CHIP.has(node.type)) before.chipNext = true;
    if (leaf || !inline) before = node.type === 'text' ? node : null;
    // Two blocks never read as one word.
    if (!inline && !isBreak && (!leaf || node.type === 'fence' || node.type === 'code_block')) {
      if (node.type !== 'math_inline' && text !== '' && !text.endsWith('\n')) text += '\n';
    }
    node.textStart = text.length;
    seen.push(node);
    if (isBreak) text += '\n';
    else if (leaf) text += node.content ?? '';
    node.children.forEach(walk);
  };
  nodes.forEach(walk);
  for (const node of seen) node.textFromEnd = text.length - node.textStart!;
  return text;
}

export interface FindRange {
  start: number;
  end: number;
  /** The match the reader is on. */
  active: boolean;
}

/** Curly quotes match straight ones, whatever the keyboard or the typographer wrote. */
const fold = (text: string) => text.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

/**
 * `text` as `findMatches` searches it, or null when folding changed its length
 * (`İ`): then nothing in it matches. Find in chat keeps this per message.
 */
export function foldForFind(text: string): string | null {
  const folded = fold(text);
  return folded.length === text.length ? folded : null;
}

/** `findMatches(text, query).length`, given `foldForFind(text)` and `foldForFind(query)`. */
export function countFolded(haystack: string | null, needle: string | null): number {
  if (haystack === null || needle === null || !needle.trim()) return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

/** Where `query` stands in `text`, ignoring case. Matches never overlap. */
export function findMatches(text: string, query: string): { start: number; end: number }[] {
  const needle = fold(query);
  const found: { start: number; end: number }[] = [];
  if (!needle.trim()) return found;
  const haystack = fold(text);
  // A character whose lower case is longer (İ) would shift every index after it.
  if (haystack.length !== text.length) return found;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) {
    found.push({ start: at, end: at + needle.length });
  }
  return found;
}

/** `active` is the ordinal, inside this text, of the match the reader is on. */
export function findRanges(text: string, query: string, active: number | null): FindRange[] | null {
  const matches = findMatches(text, query);
  return matches.length > 0 ? matches.map((match, index) => ({ ...match, active: index === active })) : null;
}

export interface TextMarks {
  ramp?: RevealRamp | null;
  /** Characters of the message after this block's end. */
  after?: number;
  ranges?: readonly FindRange[] | null;
}

export interface MarkSpan {
  text: string;
  alpha: number;
  match: 'none' | 'match' | 'active';
}

/**
 * The most matches one span draws: more cut a 1 MB paragraph into a million
 * native text nodes. The ones nearest the match the reader is on are drawn;
 * Find in chat still counts and steps through every match.
 */
export const MAX_DRAWN_MATCHES = 500;

const inOrder = new WeakMap<readonly FindRange[], boolean>();

/** True when each range ends before the next starts. A block's spans share its array: checked once. */
function rangesInOrder(ranges: readonly FindRange[]): boolean {
  let sorted = inOrder.get(ranges);
  if (sorted === undefined) {
    sorted = true;
    for (let i = 1; i < ranges.length && sorted; i++) sorted = ranges[i - 1].end <= ranges[i].start;
    inOrder.set(ranges, sorted);
  }
  return sorted;
}

/** `ranges` that touch `[from, to)`, at most `MAX_DRAWN_MATCHES` around the active one. */
function rangesIn(ranges: readonly FindRange[], from: number, to: number): readonly FindRange[] {
  const sorted = rangesInOrder(ranges);
  let inside: readonly FindRange[];
  if (sorted) {
    // `findMatches` hands them in order and apart: halve to the first that ends after `from`.
    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (ranges[mid].end > from) high = mid;
      else low = mid + 1;
    }
    let end = low;
    while (end < ranges.length && ranges[end].start < to) end += 1;
    inside = ranges.slice(low, end);
  } else {
    inside = ranges.filter((range) => range.end > from && range.start < to);
  }
  if (inside.length <= MAX_DRAWN_MATCHES) return inside;
  const active = Math.max(0, inside.findIndex((range) => range.active));
  const first = Math.min(Math.max(0, active - (MAX_DRAWN_MATCHES >> 1)), inside.length - MAX_DRAWN_MATCHES);
  return inside.slice(first, first + MAX_DRAWN_MATCHES);
}

/** `text`, cut wherever its ink or its highlight changes. */
export function markSpans(text: string, start: number, fromEnd: number, marks: TextMarks | null | undefined): MarkSpan[] {
  const whole: MarkSpan[] = [{ text, alpha: 1, match: 'none' }];
  if (!marks || !text) return whole;
  const last = fromEnd + (marks.after ?? 0);
  const ranges = marks.ranges ? rangesIn(marks.ranges, start, start + text.length) : [];
  const cuts = new Set<number>([0, text.length]);
  for (const stop of marks.ramp ?? []) cuts.add(last - stop.upTo);
  for (const range of ranges) cuts.add(range.start - start).add(range.end - start);
  const edges = [...cuts].filter((cut) => cut >= 0 && cut <= text.length).sort((a, b) => a - b);
  const spans: MarkSpan[] = [];
  // `ranges` are in order and apart, and so are the edges: one cursor finds each edge's match.
  let next = 0;
  for (let i = 0; i + 1 < edges.length; i++) {
    const at = start + edges[i];
    while (next < ranges.length && ranges[next].end <= at) next += 1;
    const range = next < ranges.length && ranges[next].start <= at ? ranges[next] : undefined;
    const span: MarkSpan = {
      text: text.slice(edges[i], edges[i + 1]),
      alpha: rampAlpha(marks.ramp, last - edges[i]),
      match: range ? (range.active ? 'active' : 'match') : 'none',
    };
    const previous = spans[spans.length - 1];
    if (previous && previous.alpha === span.alpha && previous.match === span.match) previous.text += span.text;
    else spans.push(span);
  }
  return spans;
}

/** The last character of `text`, a surrogate pair whole: `Array.from(text).pop()` without the array. */
export function lastCodePoint(text: string): string {
  const low = text.charCodeAt(text.length - 1);
  if (low >= 0xdc00 && low <= 0xdfff && text.length > 1) {
    const high = text.charCodeAt(text.length - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(-2);
  }
  return text.slice(-1);
}
