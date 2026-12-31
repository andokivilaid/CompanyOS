import { TYPE } from '@/lib/markdown/markdown-layout';
import { textLineWidth } from '@/lib/markdown/table-layout';

/** A table cell's side padding (px-3, both sides), and room for sub-point rounding: an exact fit still wraps. */
const PADDING = 24 + 2;
/** How many lines a text cell may take before the table reads better as records. Two columns leave room for more. */
const TEXT_LINES = 2;
const TEXT_LINES_PAIR = 4;

/** At the cell's own size. An average advance gave `Produce` less than it needs, and its last letter wrapped. */
const measure = (text: string) => textLineWidth(text, TYPE.sm.fontSize);
const longestWord = (text: string) => Math.max(0, ...text.split(/\s+/).map(measure));

/**
 * Column widths that fill `width`, or null when the table does not fit a phone. The chat never scrolls sideways, so
 * the table must fit or change shape. A number stays on one line; text may wrap, but never inside a word.
 */
export function phoneColumns(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  numeric: readonly boolean[],
  width: number,
  fontScale: number,
): number[] | null {
  const lines = columns.length === 2 ? TEXT_LINES_PAIR : TEXT_LINES;
  const size = (points: number) => Math.ceil(points * fontScale) + PADDING;
  const cells = columns.map((_, c) => rows.map((row) => row[c] ?? ''));
  const longest = columns.map((column, c) => Math.max(measure(column), ...cells[c]!.map(measure)));
  const least = columns.map((column, c) => {
    const word = Math.max(longestWord(column), ...cells[c]!.map(longestWord));
    const body = Math.max(0, ...cells[c]!.map(measure));
    return size(numeric[c] ? Math.max(longestWord(column), body) : Math.max(word, body / lines));
  });
  const spare = width - least.reduce((sum, w) => sum + w, 0);
  if (spare < 0) return null;
  // Room left goes to the columns that would wrap, by how much they lack; then to all, equally.
  const lack = longest.map((points, c) => Math.max(0, size(points) - least[c]!));
  const lacking = lack.reduce((sum, w) => sum + w, 0);
  const toLack = Math.min(spare, lacking);
  const even = (spare - toLack) / columns.length;
  return least.map((w, c) => w + (lacking > 0 ? (lack[c]! / lacking) * toLack : 0) + even);
}
