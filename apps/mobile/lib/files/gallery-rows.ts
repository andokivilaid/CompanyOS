/** The space between two pictures. */
export const GALLERY_GAP = 4;
/** The shape of a picture before its size is known: a screenshot of a wide window. */
export const UNKNOWN_RATIO = 1.5;

/** A very long or very wide picture is cropped to this: no whole screen, no sliver. */
const MIN_RATIO = 0.5;
const MAX_RATIO = 3;
export const tileRatio = (ratio: number | undefined): number =>
  ratio && Number.isFinite(ratio) ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)) : UNKNOWN_RATIO;

/** The row height the breaks aim for, on a phone and on a tablet. */
const TARGET = { phone: 150, tablet: 190 };
const TALLEST = { alone: 340, inRow: 240 };

export interface GalleryBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Pictures in rows, in order, as web draws them: every picture of a row has
 * the same height and its own shape, and the row fills the line. The breaks
 * are the ones that keep all rows closest to one height; a row of few tall
 * pictures stays small and does not fill the line. Pure.
 */
export function galleryBoxes(ratios: readonly number[], width: number): { boxes: GalleryBox[]; height: number } {
  const target = width < 480 ? TARGET.phone : TARGET.tablet;
  const tallest = ratios.length === 1 ? TALLEST.alone : TALLEST.inRow;
  const rowHeight = (sum: number, count: number) => (width - GALLERY_GAP * (count - 1)) / sum;
  // best[i]: the least cost of the first i pictures, and where their last row starts.
  const best = [{ cost: 0, start: 0 }];
  for (let end = 1; end <= ratios.length; end++) {
    let pick = { cost: Infinity, start: 0 };
    let sum = 0;
    for (let start = end - 1; start >= 0; start--) {
      sum += ratios[start]!;
      const cost = best[start]!.cost + (rowHeight(sum, end - start) / target - 1) ** 2;
      if (cost < pick.cost) pick = { cost, start };
    }
    best.push(pick);
  }
  const starts: number[] = [];
  for (let end = ratios.length; end > 0; end = best[end]!.start) starts.unshift(best[end]!.start);
  const boxes: GalleryBox[] = [];
  let top = 0;
  starts.forEach((start, row) => {
    const shapes = ratios.slice(start, starts[row + 1]);
    const height = Math.min(tallest, rowHeight(shapes.reduce((total, ratio) => total + ratio, 0), shapes.length));
    let left = 0;
    for (const ratio of shapes) {
      boxes.push({ left, top, width: ratio * height, height });
      left += ratio * height + GALLERY_GAP;
    }
    top += height + GALLERY_GAP;
  });
  return { boxes, height: Math.max(0, top - GALLERY_GAP) };
}
