import { describe, expect, test } from 'bun:test';
import { inflateSync } from 'node:zlib';

import { circleSwatchPng, MAX_SWATCH_CACHE_ENTRIES, parseHexColor, swatchCacheSize } from './swatch-png';

function decode(url: string) {
  expect(url.startsWith('data:image/png;base64,')).toBe(true);
  const bytes = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64');
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const idatLength = bytes.readUInt32BE(33);
  expect(bytes.toString('latin1', 37, 41)).toBe('IDAT');
  const raw = inflateSync(bytes.subarray(41, 41 + idatLength));
  const pixel = (x: number, y: number) => {
    const p = y * (width * 4 + 1) + 1 + x * 4;
    return [...raw.subarray(p, p + 4)];
  };
  return { width, height, pixel };
}

describe('circleSwatchPng', () => {
  test('a valid PNG: the colour at the centre, clear corners', () => {
    const png = decode(circleSwatchPng('#22c55e', 48)!);
    expect(png.width).toBe(48);
    expect(png.height).toBe(48);
    expect(png.pixel(24, 24)).toEqual([0x22, 0xc5, 0x5e, 255]);
    expect(png.pixel(0, 0)[3]).toBe(0);
  });

  test('fill leaves a clear margin around a smaller dot', () => {
    const png = decode(circleSwatchPng('#3b82f6', 66, 0.62)!);
    expect(png.pixel(33, 33)).toEqual([0x3b, 0x82, 0xf6, 255]);
    expect(png.pixel(5, 33)[3]).toBe(0);
  });

  test('the same colour and size come back from the cache', () => {
    expect(circleSwatchPng('#f97316', 20)).toBe(circleSwatchPng('#f97316', 20));
  });

  test('an unreadable colour gives null', () => {
    expect(circleSwatchPng('rgb(1,2,3)')).toBeNull();
    expect(parseHexColor('#abc')).toEqual([0xaa, 0xbb, 0xcc, 255]);
    expect(parseHexColor('#11223380')).toEqual([0x11, 0x22, 0x33, 0x80]);
  });

  test('cache size stays bounded when many unique colours are generated', () => {
    for (let i = 0; i < MAX_SWATCH_CACHE_ENTRIES + 25; i++) {
      const hex = `#${i.toString(16).padStart(6, '0')}`;
      expect(circleSwatchPng(hex, 8)).toBeTruthy();
    }
    expect(swatchCacheSize()).toBeLessThanOrEqual(MAX_SWATCH_CACHE_ENTRIES);
  });
});
