import { describe, expect, test } from 'bun:test';

import { GALLERY_GAP, galleryBoxes, tileRatio, UNKNOWN_RATIO } from './gallery-rows';

const WIDE = 16 / 9;
const TALL = 9 / 16;
const rowsOf = (ratios: number[], width: number) => {
  const { boxes } = galleryBoxes(ratios, width);
  return [...new Set(boxes.map((box) => box.top))].map((top) => boxes.filter((box) => box.top === top));
};

describe('galleryBoxes', () => {
  test('every picture has its shape, and a row has one height and stays in the line', () => {
    const ratios = [WIDE, TALL, 1, WIDE, WIDE, 1, TALL];
    const { boxes, height } = galleryBoxes(ratios, 600);
    expect(boxes).toHaveLength(7);
    boxes.forEach((box, at) => expect(box.width / box.height).toBeCloseTo(ratios[at]!));
    for (const row of rowsOf(ratios, 600)) {
      expect(new Set(row.map((box) => box.height)).size).toBe(1);
      expect(row.at(-1)!.left + row.at(-1)!.width).toBeLessThanOrEqual(600.01);
      for (let at = 1; at < row.length; at++) expect(row[at]!.left - row[at - 1]!.left - row[at - 1]!.width).toBeCloseTo(GALLERY_GAP);
    }
    expect(height).toBeCloseTo(boxes.at(-1)!.top + boxes.at(-1)!.height);
  });

  test('five wide screenshots stand in rows that read, not in one column', () => {
    const rows = rowsOf(Array(5).fill(WIDE), 600);
    expect(rows.length).toBeLessThan(4);
    for (const row of rows) expect(row[0]!.height).toBeGreaterThan(100);
  });

  test('on a phone, wide screenshots stand two in a row at most', () => {
    for (const row of rowsOf(Array(6).fill(WIDE), 340)) expect(row.length).toBeLessThanOrEqual(2);
  });

  test('one tall picture does not fill the screen', () => {
    expect(galleryBoxes([TALL], 600).height).toBeLessThanOrEqual(340);
  });

  test('no pictures take no space', () => {
    expect(galleryBoxes([], 600)).toEqual({ boxes: [], height: 0 });
  });
});

test('a picture with no size, or an extreme one, gets a shape that reads', () => {
  expect(tileRatio(undefined)).toBe(UNKNOWN_RATIO);
  expect(tileRatio(Number.NaN)).toBe(UNKNOWN_RATIO);
  expect(tileRatio(0.05)).toBe(0.5);
  expect(tileRatio(20)).toBe(3);
});
