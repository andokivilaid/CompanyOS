import { expect, test } from 'bun:test';

import { GALLERY_GAP, galleryBoxes, tileRatio, UNKNOWN_RATIO } from './gallery-rows';

const WIDTH = 360;
const rows = (ratios: number[]) => {
  const tops = galleryBoxes(ratios, WIDTH).boxes.map((box) => box.top);
  return [...new Set(tops)].map((top) => tops.filter((other) => other === top).length);
};

test('every picture keeps its shape, and no row is wider than the line', () => {
  for (const ratios of [[1.5], [0.5, 0.5], [16 / 9, 1, 0.56], [1.5, 1.5, 1.5, 1.5, 1.5], [3, 0.5, 1, 1.78, 0.75, 1.33]]) {
    const { boxes, height } = galleryBoxes(ratios, WIDTH);
    expect(boxes).toHaveLength(ratios.length);
    boxes.forEach((box, i) => {
      expect(box.width / box.height).toBeCloseTo(ratios[i]!);
      expect(box.left + box.width).toBeLessThanOrEqual(WIDTH + 0.01);
      expect(box.top + box.height).toBeLessThanOrEqual(height + 0.01);
    });
  }
});

test('phone screenshots share a row; wide pictures stand two by two', () => {
  expect(rows([0.5, 0.5, 0.5, 0.5])).toEqual([4]);
  expect(rows([1.5, 1.5, 1.5, 1.5])).toEqual([2, 2]);
  const [first, second] = galleryBoxes([1.5, 1.5], WIDTH).boxes;
  expect(second!.left).toBeCloseTo(first!.width + GALLERY_GAP);
});

test('a lone tall picture never takes the whole screen', () => {
  expect(galleryBoxes([0.5], WIDTH).height).toBe(340);
  expect(galleryBoxes([], WIDTH)).toEqual({ boxes: [], height: 0 });
});

test('an unknown or extreme shape is held in bounds', () => {
  expect(tileRatio(undefined)).toBe(UNKNOWN_RATIO);
  expect(tileRatio(0.1)).toBe(0.5);
  expect(tileRatio(9)).toBe(3);
});
