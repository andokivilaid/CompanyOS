import { TYPE, web } from './markdown-layout';

/** The part of a react-native-markdown-display AST node the table reads. */
export type TableAstNode = {
  type: string;
  content?: string;
  attributes?: Record<string, unknown>;
  children?: TableAstNode[];
};


/**
 * Roobert advances for ASCII 32-126 in 1/100 em, the wider of Regular and
 * SemiBold. An average is wrong for short words: it gave `Change` 50 pt of the
 * 56 it needs, and the last letter wrapped. Digits use their tabular width.
 */
const GLYPH_WIDTHS = [
  24, 27, 40, 71, 59, 71, 67, 21, 31, 31, 45, 65, 23, 41, 24, 45, 64, 64, 64, 64, 64, 64, 64, 64, 64, 64, 24, 27, 65, 65,
  65, 50, 91, 68, 63, 73, 70, 58, 56, 75, 72, 28, 36, 67, 54, 87, 72, 78, 61, 78, 65, 60, 58, 69, 66, 100, 59, 63, 60, 33,
  45, 33, 65, 60, 24, 55, 61, 56, 61, 56, 39, 61, 59, 25, 25, 54, 25, 89, 59, 60, 61, 61, 39, 47, 40, 59, 51, 77, 50, 50,
  49, 34, 26, 34, 65,
];
/** Accented letters, dashes, half of an emoji. */
const GLYPH_OTHER = 66;
/** CJK and fullwidth forms are one em wide. */
const GLYPH_FULL = 100;
/** Inline code is mono and one step smaller than the cell's text, in a chip with side padding. */
const GLYPH_MONO = 58;
const CODE_CHIP_PADDING = 12;
/** Sub-point rounding differs per platform; without it an exact fit still wraps. */
const TEXT_SLACK = 2;
export const TABLE_CELL_PADDING_X = web(4);
export const TABLE_CELL_PADDING_Y = web(2);
/** Horizontal gutter between columns in the borderless native mobile table. */
export const TABLE_COLUMN_GAP = 16;
const TABLE_MIN_COLUMN = 44;
/** Body cells wrap past this width; headers never wrap (`whitespace-nowrap`). */
const TABLE_MAX_BODY_TEXT = 240;
/** Cap per-column width in mobile tables so descriptions wrap cleanly instead of endless horizontal scrolling. */
const MOBILE_MAX_COLUMN = 220;
const MOBILE_MAX_HEADER_MIN = 140;
const MOBILE_MAX_WORD_MIN = 116;

export type TableColumnAlign = 'left' | 'center' | 'right';

/** Plain text of an AST node. */
export function nodeText(node: TableAstNode | undefined): string {
  if (!node) return '';
  if (node.content) return node.content;
  return (node.children ?? []).map(nodeText).join('');
}

export type TableSection<N extends TableAstNode = TableAstNode> = { isHeader: boolean; rows: N[][] };

/** The `thead`/`tbody` rows of a `table` node, each row reduced to its cells. */
export function tableSections<N extends TableAstNode>(table: N): TableSection<N>[] {
  const sections: TableSection<N>[] = [];
  for (const section of (table.children ?? []) as N[]) {
    const rows: N[][] = [];
    for (const row of (section.children ?? []) as N[]) {
      if (row.type === 'tr') rows.push(((row.children ?? []) as N[]).filter((c) => c.type === 'th' || c.type === 'td'));
    }
    if (rows.length > 0) sections.push({ isHeader: section.type === 'thead', rows });
  }
  return sections;
}

/**
 * The widest row's cell count. A loop, not `Math.max(...rows)`: spreading a
 * row count past the engine's argument limit (~65k on Hermes, 1M on JSC)
 * throws `RangeError`, and a 1 MB table has hundreds of thousands of rows.
 */
export function tableColumnCount(sections: readonly TableSection[]): number {
  let count = 0;
  for (const section of sections) {
    for (const row of section.rows) if (row.length > count) count = row.length;
  }
  return count;
}

const NUMERIC_CELL_PATTERN =
  /^(?:[+\-−±~≈<>≤≥]?\s*(?:[$€£¥₹#])?\s*\d[\d,._]*\s*(?:%|x|×|k|m|b|t|ms|s|min|hr|h|d|kb|mb|gb|tb|kb\/s|mb\/s|gb\/s|b\/s|px|pt|rem|em)?\s*|—|-|–|n\/a)$/i;

/**
 * True when a table body cell holds a numeric/metric/ID value (`42`, `−85%`,
 * `#13410`, `$1,240`, `2 Mb/s`, `12 ms`) that benefits from right alignment and
 * `tabular-nums`.
 */
export function isNumericTableValue(raw: string): boolean {
  const text = raw.trim();
  if (!text) return true;
  if (text.length > 22) return false;
  return NUMERIC_CELL_PATTERN.test(text);
}

function explicitCellAlign(cell: TableAstNode | undefined): TableColumnAlign | null {
  const style = typeof cell?.attributes?.style === 'string' ? cell.attributes.style.toLowerCase() : '';
  if (style.includes('text-align:right')) return 'right';
  if (style.includes('text-align:center')) return 'center';
  if (style.includes('text-align:left')) return 'left';
  return null;
}

export interface TableColumnMeta {
  align: TableColumnAlign;
  numeric: boolean;
}

/**
 * Resolves per-column alignment and `tabular-nums` eligibility: honours explicit
 * GFM `:---:` / `---:` alignment first, then auto-right-aligns numeric/metric
 * columns (column index > 0) for crisp vertical scanning.
 */
export function tableColumnMeta(sections: TableSection[], colCount: number): TableColumnMeta[] {
  const bodyRows = sections.filter((s) => !s.isHeader).flatMap((s) => s.rows);
  const headerRow = sections.find((s) => s.isHeader)?.rows[0] ?? [];
  const meta: TableColumnMeta[] = [];

  for (let col = 0; col < colCount; col++) {
    let explicit = explicitCellAlign(headerRow[col]);
    let nonEmpty = 0;
    let allNumeric = true;
    for (let r = 0; r < bodyRows.length; r++) {
      const cell = bodyRows[r][col];
      if (!explicit) explicit = explicitCellAlign(cell);
      const text = nodeText(cell).trim();
      if (!text || text === '—' || text === '-') continue;
      nonEmpty += 1;
      if (!isNumericTableValue(text)) {
        allNumeric = false;
      }
    }
    const numeric = nonEmpty > 0 && allNumeric;
    const align: TableColumnAlign = explicit ?? (col > 0 && numeric ? 'right' : 'left');
    meta.push({ align, numeric });
  }
  return meta;
}

export interface MobileTableLayout {
  scrollable: boolean;
  colWidths: number[];
  totalWidth: number;
}

/** Space, tab, newline, slash and hyphen break naturally on mobile. */
function breaksAfter(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47 || ch === 45;
}

function glyphWidth(ch: number, mono: boolean): number {
  if (ch >= 32 && ch < 127) return mono ? GLYPH_MONO : GLYPH_WIDTHS[ch - 32];
  return ch >= 0x2e80 && (ch < 0xd800 || ch > 0xdfff) ? GLYPH_FULL : GLYPH_OTHER;
}

/** The width of `text` on one line and of its longest unbreakable run, in points. */
function measureCell(text: string, mono: boolean): { line: number; word: number } {
  const em = TYPE.table.fontSize / 100;
  let line = 0;
  let word = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    const width = glyphWidth(ch, mono);
    line += width;
    run += width;
    if (breaksAfter(ch)) {
      if (ch === 47 || ch === 45) word = Math.max(word, run);
      run = 0;
    } else if (run > word) {
      word = run;
    }
  }
  const extra = TEXT_SLACK + (mono ? CODE_CHIP_PADDING : 0);
  return { line: line * em + extra, word: word * em + extra };
}

/** The width `text` needs on one line at `fontSize`, in points, from Roobert's own advances. */
export function textLineWidth(text: string, fontSize: number): number {
  let em = 0;
  for (let i = 0; i < text.length; i++) em += glyphWidth(text.charCodeAt(i), false);
  return (em * fontSize) / 100;
}

function hasInlineCode(node: TableAstNode | undefined): boolean {
  return (node?.children ?? []).some((child) => child.type === 'code_inline' || hasInlineCode(child));
}

/**
 * Computes mobile-native borderless table column widths:
 * - Compact tables (up to 4 columns whose comfortable minimums fit inside the
 *   viewport) fill the viewport width with clean multi-line wrapping and zero
 *   horizontal scrolling.
 * - Wide tables (5+ columns or narrow viewports / large Dynamic Type) scroll
 *   horizontally with capped column widths so descriptions stay scannable.
 */
export function computeMobileTableLayout(
  sections: TableSection[],
  colCount: number,
  viewportWidth: number,
  fontScale = 1,
): MobileTableLayout {
  if (colCount <= 0) return { scrollable: false, colWidths: [], totalWidth: 0 };
  const scale = Math.max(0.85, fontScale);
  const totalGutter = Math.max(0, colCount - 1) * TABLE_COLUMN_GAP;

  const mins: number[] = [];
  const ideals: number[] = [];

  for (let col = 0; col < colCount; col++) {
    let header = 0;
    let body = 0;
    let word = 0;
    for (const section of sections) {
      for (const row of section.rows) {
        const cell = row[col];
        const text = nodeText(cell).trim();
        if (!text) continue;
        const size = measureCell(text, hasInlineCode(cell));
        // A value and its unit (`820 ms`) stay on one line.
        word = Math.max(word, isNumericTableValue(text) ? size.line : size.word);
        if (section.isHeader) header = Math.max(header, size.line);
        else body = Math.max(body, size.line);
      }
    }

    const headerW = Math.ceil(Math.min(MOBILE_MAX_HEADER_MIN, header) * scale);
    const wordW = Math.ceil(Math.min(MOBILE_MAX_WORD_MIN, word) * scale);
    const bodyW = Math.ceil(Math.min(MOBILE_MAX_COLUMN, body) * scale);

    const minW = Math.max(Math.ceil(48 * scale), Math.min(Math.ceil(132 * scale), Math.max(headerW, wordW)));
    const idealW = Math.max(minW, Math.min(Math.ceil(MOBILE_MAX_COLUMN * scale), Math.max(headerW, bodyW)));
    mins.push(minW);
    ideals.push(idealW);
  }

  const target = Math.floor(viewportWidth);
  const sumMin = mins.reduce((a, b) => a + b, 0);
  const available = target - totalGutter;

  if (target > 0 && colCount <= 4 && sumMin <= available) {
    const sumIdeal = ideals.reduce((a, b) => a + b, 0);
    let colWidths: number[];
    if (sumIdeal <= available) {
      // Every column already fits unwrapped: share spare width proportionally
      // so the table aligns flush from left margin to right margin.
      const extra = available - sumIdeal;
      const weightSum = ideals.reduce((a, b) => a + b, 0) || 1;
      colWidths = ideals.map((w) => w + Math.floor((extra * w) / weightSum));
    } else {
      // Fit within viewport: give each column its minimum first, then share
      // remaining space in proportion to how much extra text each column holds.
      const extra = available - sumMin;
      const slacks = ideals.map((ideal, i) => Math.max(1, ideal - mins[i]));
      const slackSum = slacks.reduce((a, b) => a + b, 0) || 1;
      colWidths = mins.map((minW, i) => minW + Math.floor((extra * slacks[i]) / slackSum));
    }
    const diff = available - colWidths.reduce((a, b) => a + b, 0);
    colWidths[colWidths.length - 1] += diff;
    return { scrollable: false, colWidths, totalWidth: target };
  }

  // Wide table: horizontal scroll with generous readable column widths.
  const scrollWidths = ideals.map((w) => Math.max(Math.ceil(68 * scale), Math.ceil(w)));
  const totalWidth = scrollWidths.reduce((a, b) => a + b, 0) + totalGutter;
  return {
    scrollable: target <= 0 ? colCount > 3 : totalWidth > target,
    colWidths: scrollWidths,
    totalWidth,
  };
}

/** One width per column, shared by every row, header included. */
export function tableColumnWidths(sections: TableSection[], colCount: number): number[] {
  const colWidths: number[] = [];
  for (let col = 0; col < colCount; col++) {
    let header = 0;
    let body = 0;
    for (const section of sections) {
      for (const row of section.rows) {
        const width = nodeText(row[col]).length * 7.7;
        if (section.isHeader) header = Math.max(header, width);
        else body = Math.max(body, Math.min(width, TABLE_MAX_BODY_TEXT));
      }
    }
    colWidths.push(Math.max(Math.max(header, body) + 2 * TABLE_CELL_PADDING_X, TABLE_MIN_COLUMN));
  }
  return colWidths;
}

/**
 * Whole-point column widths that fill the viewport. Extra room is shared in
 * proportion and the last column takes the rounding remainder. Every row uses
 * these exact widths, so each column divider is one straight line.
 */
export function fitColumnWidths(widths: number[], viewport: number): number[] {
  const natural = widths.map((w) => Math.ceil(w));
  const total = natural.reduce((sum, w) => sum + w, 0);
  const target = Math.floor(viewport);
  if (total === 0 || total >= target) return natural;
  const fitted = natural.map((w) => Math.floor((w * target) / total));
  fitted[fitted.length - 1] += target - fitted.reduce((sum, w) => sum + w, 0);
  return fitted;
}
