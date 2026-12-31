/**
 * Unified prose AST & flat-span compiler for cross-block native text selection.
 *
 * Adjacent pure-prose markdown blocks (paragraphs, headings, bullet lists,
 * ordered lists) compile into a single flat sequence of styled text runs so
 * they render inside ONE native selectable text view (`RNUITextView` on iOS
 * dev/prod builds, read-only `UITextView` via `TextInput` on iOS runtimes
 * without `RNUITextView`, and selectable `Text` on Android). Users can drag
 * selection handles continuously across paragraphs, headings, and list items
 * in one gesture.
 *
 * Any construct that needs its own native view (tables, fenced/indented code,
 * blockquotes, horizontal rules, images, math, HTML, or hex-swatch inline
 * code) breaks the prose run and renders through its dedicated block component.
 */
import { classifyInlineCode } from '@/lib/markdown/inline-code';
import { collapsedGap, type BlockKind } from '@/lib/markdown/markdown-layout';

export interface MarkdownItToken {
  type: string;
  tag?: string;
  content?: string;
  nesting?: number;
  children?: MarkdownItToken[] | null;
  attrs?: [string, string][] | null;
  attrGet?: (name: string) => string | null;
}

export interface MarkdownItLike {
  parse?: (src: string, env: Record<string, unknown>) => MarkdownItToken[];
}

export type ProseHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export interface ProseRun {
  text: string;
  /** Heading level if this run belongs to a heading. */
  heading?: ProseHeadingLevel;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  underline?: boolean;
  /** `==text==`: a highlighter behind the text. */
  mark?: boolean;
  /** Text to raise or lower (`<sup>`, `<sub>`, a footnote number). */
  shift?: 'sub' | 'sup';
  /** A keyboard key. */
  kbd?: boolean;
  code?: boolean;
  /** True for bullet/ordered list markers so they render crisp and tabular. */
  marker?: 'bullet' | 'ordered';
  /** Vertical spacer height in pt for a blank-line separator (`text === '\n'`). */
  spacerHeight?: number;
  /** External link target (`http(s)` / `mailto`). */
  linkHref?: string;
  /** Inline code click action (`url` or workspace `path`). */
  codeAction?: { kind: 'url' | 'path'; value: string };
}

export interface CompiledProseBlock {
  firstKind: BlockKind;
  lastKind: BlockKind;
  runs: ProseRun[];
  hasInteractiveSpan: boolean;
}

interface InlineState {
  heading?: ProseHeadingLevel;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  underline: boolean;
  mark: boolean;
  linkHref?: string;
}

const ALLOWED_BLOCK_TOKENS = new Set([
  'paragraph_open',
  'paragraph_close',
  'heading_open',
  'heading_close',
  // Lists are left out (Jay, 2026-12-21): one native text view cannot hang a
  // wrapped line under the item's text, so a second line fell under the
  // bullet. A list renders as rows (marker column · text column), the same
  // marker for every item, a link in it or not.
  'inline',
]);

const ALLOWED_INLINE_TOKENS = new Set([
  'text',
  'softbreak',
  'hardbreak',
  'strong_open',
  'strong_close',
  'em_open',
  'em_close',
  's_open',
  's_close',
  'link_open',
  'link_close',
  'code_inline',
  'u_open',
  'u_close',
  'mark_open',
  'mark_close',
  'sub',
  'sup',
  'kbd',
]);

function readAttr(token: MarkdownItToken, name: string): string | null {
  if (typeof token.attrGet === 'function') return token.attrGet(name);
  const found = token.attrs?.find(([k]) => k === name);
  return found ? found[1] : null;
}

function headingLevelOf(tag: string | undefined): ProseHeadingLevel | null {
  switch (tag) {
    case 'h1':
      return 1;
    case 'h2':
      return 2;
    case 'h3':
      return 3;
    case 'h4':
      return 4;
    case 'h5':
      return 5;
    case 'h6':
      return 6;
    default:
      return null;
  }
}

function bulletPrefixForDepth(depth: number): string {
  const indent = '  '.repeat(Math.max(0, depth));
  const glyph = depth === 0 ? '•' : depth === 1 ? '◦' : '▪';
  return `${indent} ${glyph}  `;
}

function orderedPrefixForDepth(depth: number, index: number): string {
  const indent = '  '.repeat(Math.max(0, depth));
  return `${indent} ${index}.  `;
}

function pushRun(runs: ProseRun[], next: ProseRun): void {
  if (!next.text) return;
  const prev = runs[runs.length - 1];
  if (
    prev &&
    !prev.spacerHeight &&
    !next.spacerHeight &&
    prev.heading === next.heading &&
    prev.bold === next.bold &&
    prev.italic === next.italic &&
    prev.strike === next.strike &&
    prev.underline === next.underline &&
    prev.mark === next.mark &&
    prev.shift === next.shift &&
    prev.kbd === next.kbd &&
    prev.code === next.code &&
    prev.marker === next.marker &&
    prev.linkHref === next.linkHref &&
    prev.codeAction?.kind === next.codeAction?.kind &&
    prev.codeAction?.value === next.codeAction?.value
  ) {
    prev.text += next.text;
    return;
  }
  runs.push(next);
}

/**
 * Compiles one top-level markdown block into flat `ProseRun[]`, or returns
 * `null` if the block contains any construct that needs its own native view
 * (code fences, tables, blockquotes, rules, images, math, HTML, hex swatches,
 * or links when `allowInteractiveSpans` is false).
 */
export function compileProseBlock(
  markdown: string,
  md: MarkdownItLike | null | undefined,
  options: { allowInteractiveSpans: boolean },
): CompiledProseBlock | null {
  if (!md || typeof md.parse !== 'function') return null;
  let tokens: MarkdownItToken[];
  try {
    tokens = md.parse(markdown, {});
  } catch {
    return null;
  }
  if (!tokens || tokens.length === 0) return null;

  // Quick structural eligibility gate before emitting runs.
  let hasInteractiveSpan = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!ALLOWED_BLOCK_TOKENS.has(token.type)) return null;
    if (token.type === 'inline') {
      const children = token.children ?? [];
      for (let j = 0; j < children.length; j++) {
        const child = children[j];
        if (!ALLOWED_INLINE_TOKENS.has(child.type)) return null;
        if (child.type === 'link_open') {
          hasInteractiveSpan = true;
          if (!options.allowInteractiveSpans) return null;
        } else if (child.type === 'code_inline') {
          const codeKind = classifyInlineCode((child.content ?? '').trim());
          if (codeKind === 'hex') return null;
          if (codeKind === 'url' || codeKind === 'path') {
            hasInteractiveSpan = true;
            if (!options.allowInteractiveSpans) return null;
          }
        }
      }
    }
  }

  const runs: ProseRun[] = [];
  let firstKind: BlockKind | null = null;
  let lastKind: BlockKind | null = null;
  const listStack: Array<{ ordered: boolean; nextIndex: number }> = [];
  let pendingListMarker: { ordered: boolean; depth: number; index: number } | null = null;
  let activeHeading: ProseHeadingLevel | undefined;
  let inListItem = false;
  let emittedBlockInListItem = false;

  const appendBlockSeparator = (nextKind: BlockKind) => {
    if (runs.length === 0) return;
    if (listStack.length > 0) {
      // Inside lists, items separate with a clean single line break (compact gap
      // between sibling bullets/numbers, matching native mobile chat density).
      pushRun(runs, { text: '\n' });
      if (inListItem && emittedBlockInListItem) {
        pushRun(runs, { text: '\n', spacerHeight: 6 });
      }
      return;
    }
    const gap = collapsedGap(lastKind, nextKind, 'root');
    pushRun(runs, { text: '\n' });
    // The margin the same blocks have as separate views: a message that
    // settles into one text view must not move.
    if (gap > 0) pushRun(runs, { text: '\n', spacerHeight: gap });
  };

  const emitInline = (children: MarkdownItToken[], baseHeading: ProseHeadingLevel | undefined) => {
    const state: InlineState = {
      heading: baseHeading,
      bold: false,
      italic: false,
      strike: false,
      underline: false,
      mark: false,
      linkHref: undefined,
    };
    const push = (text: string, extra?: Pick<ProseRun, 'shift' | 'kbd'>) =>
      pushRun(runs, {
        text,
        heading: state.heading,
        bold: state.bold || undefined,
        italic: state.italic || undefined,
        strike: state.strike || undefined,
        underline: state.underline || undefined,
        mark: state.mark || undefined,
        linkHref: state.linkHref,
        ...extra,
      });
    for (let j = 0; j < children.length; j++) {
      const child = children[j];
      switch (child.type) {
        case 'text':
          push(child.content ?? '');
          break;
        case 'softbreak':
        case 'hardbreak':
          push('\n');
          break;
        case 'sub':
        case 'sup':
          push(child.content ?? '', { shift: child.type });
          break;
        case 'kbd':
          push(child.content ?? '', { kbd: true });
          break;
        case 'u_open':
          state.underline = true;
          break;
        case 'u_close':
          state.underline = false;
          break;
        case 'mark_open':
          state.mark = true;
          break;
        case 'mark_close':
          state.mark = false;
          break;
        case 'strong_open':
          state.bold = true;
          break;
        case 'strong_close':
          state.bold = false;
          break;
        case 'em_open':
          state.italic = true;
          break;
        case 'em_close':
          state.italic = false;
          break;
        case 's_open':
          state.strike = true;
          break;
        case 's_close':
          state.strike = false;
          break;
        case 'link_open':
          state.linkHref = readAttr(child, 'href') ?? undefined;
          break;
        case 'link_close':
          state.linkHref = undefined;
          break;
        case 'code_inline': {
          const content = child.content ?? '';
          const trimmed = content.trim();
          const codeKind = classifyInlineCode(trimmed);
          const codeAction =
            !state.linkHref && (codeKind === 'url' || codeKind === 'path')
              ? { kind: codeKind, value: trimmed }
              : undefined;
          pushRun(runs, {
            text: content,
            heading: state.heading,
            code: true,
            linkHref: state.linkHref,
            codeAction,
          });
          break;
        }
        default:
          return false;
      }
    }
    return true;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    switch (token.type) {
      case 'heading_open': {
        const level = headingLevelOf(token.tag);
        if (!level) return null;
        const kind = `heading${level}` as BlockKind;
        appendBlockSeparator(kind);
        if (!firstKind) firstKind = kind;
        lastKind = kind;
        activeHeading = level;
        break;
      }
      case 'heading_close':
        activeHeading = undefined;
        break;
      case 'paragraph_open': {
        const kind: BlockKind = listStack.length > 0 ? 'list' : 'paragraph';
        appendBlockSeparator(kind);
        if (!firstKind) firstKind = kind;
        lastKind = kind;
        if (pendingListMarker) {
          const prefix = pendingListMarker.ordered
            ? orderedPrefixForDepth(pendingListMarker.depth, pendingListMarker.index)
            : bulletPrefixForDepth(pendingListMarker.depth);
          pushRun(runs, {
            text: prefix,
            marker: pendingListMarker.ordered ? 'ordered' : 'bullet',
          });
          pendingListMarker = null;
        }
        if (inListItem) emittedBlockInListItem = true;
        break;
      }
      case 'paragraph_close':
        break;
      case 'bullet_list_open':
        if (listStack.length === 0) {
          appendBlockSeparator('list');
          if (!firstKind) firstKind = 'list';
          lastKind = 'list';
        }
        listStack.push({ ordered: false, nextIndex: 1 });
        break;
      case 'bullet_list_close':
        listStack.pop();
        break;
      case 'ordered_list_open': {
        if (listStack.length === 0) {
          appendBlockSeparator('list');
          if (!firstKind) firstKind = 'list';
          lastKind = 'list';
        }
        const startAttr = readAttr(token, 'start');
        const rawStart = startAttr !== null && startAttr !== '' ? Number(startAttr) : 1;
        const start = Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 1;
        listStack.push({ ordered: true, nextIndex: start });
        break;
      }
      case 'ordered_list_close':
        listStack.pop();
        break;
      case 'list_item_open': {
        const current = listStack[listStack.length - 1];
        if (!current) return null;
        const depth = listStack.length - 1;
        pendingListMarker = {
          ordered: current.ordered,
          depth,
          index: current.nextIndex,
        };
        current.nextIndex += 1;
        inListItem = true;
        emittedBlockInListItem = false;
        break;
      }
      case 'list_item_close':
        pendingListMarker = null;
        inListItem = false;
        emittedBlockInListItem = false;
        break;
      case 'inline': {
        if (pendingListMarker) {
          const prefix = pendingListMarker.ordered
            ? orderedPrefixForDepth(pendingListMarker.depth, pendingListMarker.index)
            : bulletPrefixForDepth(pendingListMarker.depth);
          pushRun(runs, {
            text: prefix,
            marker: pendingListMarker.ordered ? 'ordered' : 'bullet',
          });
          pendingListMarker = null;
        }
        if (!emitInline(token.children ?? [], activeHeading)) return null;
        break;
      }
      default:
        return null;
    }
  }

  if (runs.length === 0 || !firstKind || !lastKind) return null;
  return { firstKind, lastKind, runs, hasInteractiveSpan };
}

/**
 * Joins multiple adjacent compiled prose blocks into one single run sequence
 * with CSS-style collapsed vertical gaps between blocks.
 */
export function mergeCompiledProseBlocks(blocks: readonly CompiledProseBlock[]): ProseRun[] {
  const merged: ProseRun[] = [];
  let prevLastKind: BlockKind | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (i > 0 && prevLastKind !== null) {
      const gap = collapsedGap(prevLastKind, block.firstKind, 'root');
      pushRun(merged, { text: '\n' });
      if (gap > 0) pushRun(merged, { text: '\n', spacerHeight: gap });
    }
    for (let r = 0; r < block.runs.length; r++) {
      pushRun(merged, { ...block.runs[r] });
    }
    prevLastKind = block.lastKind;
  }
  return merged;
}

/**
 * The most prose one merged selectable view holds. Below it, neighbouring
 * paragraphs merge so a selection crosses them; a normal reply stays one
 * view. Above it a new view starts: a 1 MB reply merged whole was one native
 * text of 1 MB, laid out at once.
 */
export const MAX_MERGED_PROSE_CHARS = 32_000;

/** Whether a prose block of `chars` joins the view that already holds `held` characters. */
export function joinsProseView(held: number, chars: number): boolean {
  return held === 0 || held + chars <= MAX_MERGED_PROSE_CHARS;
}
