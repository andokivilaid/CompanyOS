/**
 * Generative-UI layout math shared by web and mobile: masonry placement, how a Card image is framed, and
 * whether a set of Cards shows as a grid or a list. Pure, so both hosts make the same decision.
 */

/** Height over width of a tile whose image has not loaded yet, and of the "+N" tile. */
export const UNKNOWN_RATIO = 3 / 4;

/**
 * Masonry placement: each tile, in order, goes into the column that is shorter so far (heights as
 * height-over-width ratios, so the column width cancels out). Ties go left. Returns tile indexes per column.
 */
export function masonryColumns(ratios: number[], columns = 2): number[][] {
  const placed: number[][] = Array.from({ length: columns }, () => []);
  const heights = new Array<number>(columns).fill(0);
  ratios.forEach((ratio, i) => {
    const column = heights.indexOf(Math.min(...heights));
    placed[column]!.push(i);
    heights[column]! += ratio;
  });
  return placed;
}

/** Height over width a card photo may take: wider than 16:9 or taller than 3:4 shows whole on the muted well. */
const CARD_RATIO_MIN = 9 / 16;
const CARD_RATIO_MAX = 4 / 3;
/** The share of a photo that may be cropped to fill its tile instead of showing bars. */
const CARD_CROP_MAX = 0.08;
/** An image narrower than this (in source pixels) is a logo or icon: a square tile, shown whole with room around it. */
const LOGO_MAX_WIDTH = 240;
/** An exactly square image up to this width is a brand logo or app icon too; a larger square image is a photo. */
const SQUARE_LOGO_MAX_WIDTH = 512;
/** The text under a photo, as a share of the column width, for balancing the columns before it is measured. */
export const CARD_TEXT_RATIO = 0.5;
export type CardShape = { ratio: number; fit: 'cover' | 'contain'; inset: boolean };

/** How a card image is framed, from its natural size: an inset square for a logo, else a photo at its own shape within the limits. */
export function cardImageShape(width: number, height: number): CardShape {
  if (!width || !height) return { ratio: UNKNOWN_RATIO, fit: 'cover', inset: false };
  const natural = height / width;
  if (width < LOGO_MAX_WIDTH || (width === height && width <= SQUARE_LOGO_MAX_WIDTH)) return { ratio: 1, fit: 'contain', inset: true };
  const ratio = Math.min(CARD_RATIO_MAX, Math.max(CARD_RATIO_MIN, natural));
  // Within CARD_CROP_MAX of the limit, filling the tile crops less than the bars `contain` would leave.
  return { ratio, fit: Math.abs(ratio - natural) / natural <= CARD_CROP_MAX ? 'cover' : 'contain', inset: false };
}

/** Grid or list for a set of Cards: the model's choice wins; otherwise a grid when most loaded images are photos. */
export function cardListLayout(hint: 'list' | 'grid' | undefined, shapes: CardShape[]): 'list' | 'grid' {
  if (hint) return hint;
  const photos = shapes.filter((shape) => !shape.inset).length;
  return photos > shapes.length - photos ? 'grid' : 'list';
}


export type StatTrend = 'up' | 'down' | 'flat';
export type StatTone = 'good' | 'bad' | 'neutral';

/**
 * A Stat's arrow and color, decided apart: the arrow follows the direction, the color follows what it means.
 * Fewer open bugs is a down arrow in green. Without a `tone` from the model, up counts as good and down as bad.
 */
export function statTone(props: Record<string, unknown>): { trend: StatTrend | null; tone: StatTone } {
  let trend: StatTrend | null = null;
  if (props.trend === 'up' || props.trend === 'down' || props.trend === 'flat') trend = props.trend;
  else {
    const sign = /^\s*([+\-−])\s?\S?\d/.exec(String(props.delta ?? ''))?.[1];
    trend = sign === '+' ? 'up' : sign ? 'down' : null;
  }
  const { tone } = props;
  if (tone === 'good' || tone === 'bad' || tone === 'neutral') return { trend, tone };
  return { trend, tone: trend === 'up' ? 'good' : trend === 'down' ? 'bad' : 'neutral' };
}

/** A quantity as people write it: an optional sign and currency, the digits, then a short unit ("$1,200", "8,400 EUR", "+4%"). */
const QUANTITY =
  /^[~≈<>]?\s?[+\-−]?\s?(?:[$€£¥₹]|[A-Z]{3}\s)?\s?[+\-−]?(?:\d{1,3}(?:[, ]\d{3})+|\d+)(?:[.,]\d+)?\s?(?:[KMB]|bn)?\s?(?:%|[$€£¥₹]|[A-Za-zµ]{1,3})?$/;
const CLOCK = /\b[ap]\.?m\.?$/i;
const isBlank = (value: unknown) => value == null || /^\s*[-–—]?\s*$/.test(String(value));

/** A column reads as numbers when every filled cell is a quantity: it aligns right, header included. */
export function numericColumns(columns: readonly string[], rows: readonly (readonly unknown[])[]): boolean[] {
  return columns.map((_, c) => {
    const cells = rows.map((row) => row[c]).filter((cell) => !isBlank(cell));
    return (
      cells.length > 0 &&
      cells.every((cell) => typeof cell === 'number' || (QUANTITY.test(String(cell).trim()) && !CLOCK.test(String(cell).trim())))
    );
  });
}

/** How many items a long list shows before "Show all": `limit`, or all of them when it would hide only one or two. */
export const foldedCount = (total: number, limit: number): number => (total > limit + 2 ? limit : total);
export const TABLE_ROWS_SHOWN = 10;
export const RANKED_ITEMS_SHOWN = 5;
export const CARDS_SHOWN = 4;

/** Width of one character of a 12-13px label, and the value axis column, in px. */
const LABEL_CHAR = 6.5;
const AXIS_WIDTH = 44;

/**
 * True when a bar chart reads better as rows (name, bar, value): the names do not fit under their bars, so an
 * axis would drop or cut some. Dates and other numbered labels keep the axis, because time runs left to right;
 * a value below zero keeps it too, because it needs the zero line.
 */
export function barRowsFit(labels: readonly string[], values: readonly (readonly number[])[], width: number): boolean {
  if (labels.length < 2 || width <= 0) return false;
  if (labels.every((label) => /\d/.test(label))) return false;
  if (values.some((series) => series.some((value) => value < 0))) return false;
  const longest = Math.max(...labels.map((label) => label.length)) * LABEL_CHAR;
  return longest > (width - AXIS_WIDTH) / labels.length;
}

/** A table cell that holds only a web address: the link, and the site's name to show instead of the raw address. */
export function cellLink(value: unknown): { href: string; label: string } | null {
  if (typeof value !== 'string') return null;
  const href = value.trim();
  // Two checks, not one `...\S*$` pattern: that one backtracks quadratically on a long cell with a space at its end.
  const match = /\s/.test(href) ? null : /^https?:\/\/(?:www\.)?([^/?#@]+)/i.exec(href);
  return match ? { href, label: match[1]! } : null;
}

/** One storage key per checklist content (FNV-1a), so its ticks come back when the chat is opened again. */
export function checklistKey(title: string, items: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const char of [title, ...items].join('\u0000')) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `kortix:genui-checklist:${hash.toString(36)}`;
}
