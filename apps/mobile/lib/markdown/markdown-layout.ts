import mobileType from '../ui/type-scale.json';

/**
 * Chat markdown uses the mobile conversation type scale (Jay, 2026-12-22):
 * 17/26 prose, headings a step apart in semibold, wide space above a heading
 * and little below it, so a heading belongs to the text under it. `web()` is
 * web's spacing step, for the parts that still share its metrics.
 * react-native-markdown-display takes numbers, not classes.
 */

/** One Tailwind spacing step on web, in px. */
export const WEB_SPACING_STEP = 3.68;

/** `web(5)` = the px of web's `*-5`. */
export function web(steps: number): number {
  return Math.round(steps * WEB_SPACING_STEP * 100) / 100;
}

/** Message typography. Headings stay at or above the conversation body size (17/26). */
export const TYPE = {
  body: mobileType.conversation,
  xs: { fontSize: 13, lineHeight: 16 },
  sm: { fontSize: 14, lineHeight: 20 },
  base: mobileType.conversation,
  /** Table cells. */
  table: { fontSize: 15.5, lineHeight: 22 },
  h4: { fontSize: 17, lineHeight: 24 },
  h3: { fontSize: 18.5, lineHeight: 25 },
  h2: { fontSize: 20, lineHeight: 26 },
  h1: { fontSize: 23, lineHeight: 29 },
} as const;

/** Web radii: `rounded-sm` 6, `rounded-md` 8, `rounded-lg` 10. */
export const RADIUS = { sm: 6, md: 8, lg: 10, inlineCode: 5, swatch: 3 } as const;

/** The hairline around a markdown table and a code block: one weight for both (Jay, 2026-10-20). */
export const MARKDOWN_BORDER_WIDTH = 0.5;

/** Code block (web `code-block.tsx`). */
export const CODE_BLOCK = {
  /** Header row around the 28pt round buttons. */
  captionMinHeight: 44,
  /** The label starts on the code's own left edge. */
  captionPaddingLeft: 16,
  captionPaddingRight: 10,
  /** One flat card: no inner surface, no divider (Jay, 2026-12-22). */
  radius: 20,
  captionFontSize: 14,
  captionLineHeight: 20,
  bodyMaxHeight: 520,
  bodyPaddingX: 16,
  bodyPaddingTop: 2,
  bodyPaddingBottom: 16,
  fontSize: 13.5,
  lineHeight: 20,
  letterSpacing: -0.2,
  /** Copy and full screen: 28pt round buttons (web: 25.76) with 16pt glyphs. */
  copyButtonSize: 28,
  copyIconSize: 16,
  /** The diagonal arrows read larger than the copy glyph at one size. */
  expandIconSize: 14,
  /** Web resets the copy icon 2000 ms after a copy. */
  copiedResetMs: 2000,
} as const;

/**
 * Code font metrics, read from `assets/font/Roobert/RoobertMono-Regular.ttf`
 * (`MONO_FONT_FAMILY`, the same face on iOS and Android): unitsPerEm 1000,
 * hhea ascent 1018, descent 246, line gap 0, advance 630.
 */
const MONO = { unitsPerEm: 1000, ascent: 1018, descent: 246, advance: 630 } as const;

const CHIP_FONT_SIZE = 14.5;
const CHIP_LINE_HEIGHT = 18;
const CHIP_PADDING_Y = 1;
/** No outline: a soft fill alone (Jay, 2026-12-22). */
const CHIP_BORDER = 0;
/** Glyph content box of the code font at the chip size. */
const CHIP_CONTENT = ((MONO.ascent + MONO.descent) / MONO.unitsPerEm) * CHIP_FONT_SIZE;
/** Chip text baseline above the bottom of its line: half-leading + descent. */
const CHIP_TEXT_BASELINE =
  (CHIP_LINE_HEIGHT - CHIP_CONTENT) / 2 + (MONO.descent / MONO.unitsPerEm) * CHIP_FONT_SIZE;

/**
 * Inline code: mono a step under the prose size on a soft rounded fill, no
 * outline. On iOS it is a span and `patches/react-native-uitextview` rounds its
 * fill; on Android it is a chip, placed on the baseline by `inlineCodeAnchor`.
 */
export const INLINE_CODE = {
  fontSize: CHIP_FONT_SIZE,
  lineHeight: CHIP_LINE_HEIGHT,
  letterSpacing: -0.3,
  paddingX: 5,
  paddingY: CHIP_PADDING_Y,
  borderWidth: CHIP_BORDER,
  height: CHIP_LINE_HEIGHT + 2 * CHIP_PADDING_Y + 2 * CHIP_BORDER,
  /** Chip text baseline above the bottom of the chip's text line. */
  textBaselineFromBottom: CHIP_TEXT_BASELINE,
  /** Chip text baseline above the chip's bottom edge. */
  chipBaselineFromBottom: CHIP_TEXT_BASELINE + CHIP_PADDING_Y + CHIP_BORDER,
  /** One code character, px: the code font's advance plus the tracking. */
  charWidth: (MONO.advance / MONO.unitsPerEm) * CHIP_FONT_SIZE - 0.3,
  /** Hex swatch `size-[0.8em]`. */
  swatchSize: 10.24,
  swatchGap: web(1),
} as const;

/** Roobert (all weights), from the app's TTFs: unitsPerEm 1000, hhea ascent 1018, descent 246, line gap 0. */
const ROOBERT = { ascent: 1.018, descent: 0.246 } as const;

/**
 * iOS gives an inline view's text fragment no font, and NSTextStorage fills
 * in Helvetica 12, whose descender is 2.76px (measured with NSLayoutManager).
 */
const IOS_ATTACHMENT_DESCENDER = 2.76;

/**
 * Where the inline code view goes in its line.
 *
 * The inline view is the WHOLE chip (`height`). An
 * earlier version made the view only the part above the chip's text baseline
 * and let the rest hang out of its bottom; Android clips children to their
 * parent's bounds, so the bottom 5.07px (Menlo metrics) disappeared (about 70% of the chip
 * showed). Nothing may render outside this view.
 *
 * `translateY` moves the chip so its text baseline sits on the sentence
 * baseline. Where each platform puts the view's bottom edge:
 * - Android: on the line baseline (`TextLayoutManager.kt`:
 *   `getLineBaseline(line) - placeholderHeight`). Shift down by the chip's own
 *   baseline offset. The paragraph's fixed line height leaves room below the
 *   baseline (body: 26pt line, about 6pt below the baseline).
 * - iOS: `RCTTextLayoutManager.mm` sets the bottom to the line fragment's
 *   bottom plus the fragment font's descender. The glyph rect of an
 *   attachment is the whole line fragment, and the font is Helvetica 12.
 *   That bottom sits `Roobert descent + half-leading - 2.76` above the line
 *   baseline, so the shift is the chip baseline offset minus that drop.
 */
export function inlineCodeAnchor(
  os: string,
  line: { fontSize?: number; lineHeight?: number },
  fontScale = 1,
): { height: number; translateY: number } {
  const edges = CHIP_PADDING_Y + CHIP_BORDER;
  // The whole chip: text line + padding + border on both sides.
  const height = CHIP_LINE_HEIGHT * fontScale + 2 * edges;
  // Chip text baseline above the chip's bottom edge.
  const chipBaseline = CHIP_TEXT_BASELINE * fontScale + edges;
  if (os !== 'ios') return { height, translateY: chipBaseline };

  const fontSize = (line.fontSize ?? TYPE.body.fontSize) * fontScale;
  const fontLineHeight = (ROOBERT.ascent + ROOBERT.descent) * fontSize;
  const lineHeight = line.lineHeight === undefined ? fontLineHeight : line.lineHeight * fontScale;
  const halfLeading = Math.max(0, (lineHeight - fontLineHeight) / 2);
  const drop = ROOBERT.descent * fontSize + halfLeading - IOS_ATTACHMENT_DESCENDER;
  return { height, translateY: chipBaseline - drop };
}

/** Top-level markdown constructs whose vertical margins differ on web. */
export type BlockKind =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'heading5'
  | 'heading6'
  | 'list'
  | 'blockquote'
  | 'table'
  | 'hr'
  | 'code'
  | 'math'
  | 'details';

/** Space above and below each construct. The larger of two neighbours wins. */
export const BLOCK_MARGINS: Record<BlockKind, { top: number; bottom: number }> = {
  paragraph: { top: 8, bottom: 14 },
  heading1: { top: 30, bottom: 10 },
  heading2: { top: 28, bottom: 8 },
  heading3: { top: 24, bottom: 8 },
  heading4: { top: 20, bottom: 6 },
  heading5: { top: 16, bottom: 4 },
  heading6: { top: 16, bottom: 4 },
  list: { top: 8, bottom: 16 },
  blockquote: { top: 14, bottom: 16 },
  table: { top: 10, bottom: 18 },
  hr: { top: 28, bottom: 28 },
  code: { top: 12, bottom: 18 },
  math: { top: 16, bottom: 16 },
  details: { top: 12, bottom: 16 },
};

/** Between two items of a list. */
export const LIST_ITEM_GAP = 6;
/** From the edge of a list to its text, at the default text size. */
export const LIST_INDENT = 24;
/** The circle of a task item. */
export const TASK_CIRCLE = 20;

/** Inside a list item or a quote the parts sit closer together. */
export type StackContext = 'root' | 'list' | 'blockquote';

export function marginsFor(kind: BlockKind, context: StackContext): { top: number; bottom: number } {
  if (context === 'list' && kind === 'paragraph') return { top: 8, bottom: 8 };
  if (context === 'list' && kind === 'list') return { top: LIST_ITEM_GAP, bottom: 8 };
  if (context === 'blockquote' && kind === 'paragraph') return { top: 10, bottom: 10 };
  return BLOCK_MARGINS[kind];
}

/**
 * The space between two stacked constructs. CSS collapses adjacent vertical
 * margins to the larger one; React Native adds them, which would double every
 * paragraph gap. The first construct in a container gets no top margin
 * (`first:mt-0`), so `previous === null` returns 0.
 */
export function collapsedGap(
  previous: BlockKind | null,
  next: BlockKind,
  context: StackContext = 'root',
): number {
  if (previous === null) return 0;
  return Math.max(marginsFor(previous, context).bottom, marginsFor(next, context).top);
}

/** react-native-markdown-display AST node type → construct, or null for inline/unknown nodes. */
export function kindOfNode(type: string): BlockKind | null {
  switch (type) {
    case 'paragraph':
      return 'paragraph';
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4':
    case 'heading5':
    case 'heading6':
      return type;
    case 'bullet_list':
    case 'ordered_list':
      return 'list';
    case 'blockquote':
      return 'blockquote';
    case 'table':
      return 'table';
    case 'hr':
      return 'hr';
    case 'fence':
    case 'code_block':
      return 'code';
    case 'math_block':
      return 'math';
    default:
      return null;
  }
}

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/;
const LIST_ITEM = /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/;
const BLOCKQUOTE = /^ {0,3}>/;
const TABLE_ROW = /^ {0,3}\|/;
const DETAILS_LINE = /^[ \t]*<\/?details/i;
const RULE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const INDENTED = /^(?: {4}|\t)/;
/** A display-math delimiter line (math-plugin.ts `mathBlock`): 2+ dollars, no other dollar. */
const MATH_LINE = /^ {0,3}\${2,}[^$]*$/;

function kindOfLine(line: string): BlockKind {
  const heading = HEADING.exec(line);
  if (heading) return `heading${heading[1].length}` as BlockKind;
  if (FENCE_LINE.test(line) || INDENTED.test(line)) return 'code';
  if (MATH_LINE.test(line)) return 'math';
  if (RULE.test(line)) return 'hr';
  if (LIST_ITEM.test(line)) return 'list';
  if (BLOCKQUOTE.test(line)) return 'blockquote';
  if (TABLE_ROW.test(line)) return 'table';
  if (DETAILS_LINE.test(line)) return 'details';
  return 'paragraph';
}

/**
 * A line of `block` as `block.split(/\r?\n/)` gives it: the text between two
 * newlines, without the `\r` of a `\r\n`. `start` is its index in `block`.
 */
interface BlockLine {
  start: number;
  text: string;
}

/** The line that starts at `start`. */
function lineAt(block: string, start: number): BlockLine {
  const newline = block.indexOf('\n', start);
  if (newline === -1) return { start, text: block.slice(start) };
  const end = newline > start && block.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
  return { start, text: block.slice(start, end) };
}

function firstNonBlankLine(block: string): BlockLine | null {
  for (let start = 0; ; ) {
    const line = lineAt(block, start);
    if (line.text.trim() !== '') return line;
    const newline = block.indexOf('\n', start);
    if (newline === -1) return null;
    start = newline + 1;
  }
}

function lastNonBlankLine(block: string): BlockLine | null {
  for (let end = block.length; ; ) {
    const start = end === 0 ? 0 : block.lastIndexOf('\n', end - 1) + 1;
    const line = lineAt(block, start);
    if (line.text.trim() !== '') return line;
    if (start === 0) return null;
    end = start - 1;
  }
}

/**
 * The first and last construct of one `splitMarkdownBlocks` block, read from
 * its first and last lines — enough to collapse the margin BETWEEN blocks.
 * Margins between constructs INSIDE a block come from the parsed AST instead.
 */
export function classifyBlock(block: string): { first: BlockKind; last: BlockKind } {
  const firstLine = firstNonBlankLine(block);
  if (!firstLine) return { first: 'paragraph', last: 'paragraph' };
  const first = kindOfLine(firstLine.text);
  const lastLine = lastNonBlankLine(block)!;
  if (lastLine.start === firstLine.start) return { first, last: first };

  // A collapsible section is one block to its closing tag, or to the end while it streams.
  if (first === 'details') return { first, last: first };

  let last = kindOfLine(lastLine.text);
  // An indented or lazy last line belongs to the construct the block opened.
  if (last === 'code' && !FENCE_LINE.test(lastLine.text) && (first === 'list' || first === 'blockquote')) {
    last = first;
  }
  if (last === 'paragraph' && (first === 'list' || first === 'blockquote' || first === 'code' || first === 'math')) {
    last = first;
  }
  return { first, last };
}

/**
 * `LIST_INDENT` at the default size, plus one Roobert tabular digit (0.632em)
 * per extra digit. The marker scales with Dynamic Type; its 4pt gap does not.
 */
export function orderedListGutter(itemCount: number, start = 1, fontScale = 1): number {
  const count = Math.max(itemCount, 1);
  const digits = Math.max(String(start).length, String(start + count - 1).length);
  const gap = 4;
  const numberWidth = LIST_INDENT - gap + (digits - 1) * 0.632 * TYPE.body.fontSize;
  return Math.ceil(gap + numberWidth * fontScale);
}
