import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { canReadImage, imageFileName } from './image-actions';

const before = (globalThis as { window?: unknown }).window;
beforeEach(() => {
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://app.example.test', href: 'https://app.example.test/chat' } };
});
afterEach(() => {
  (globalThis as { window?: unknown }).window = before;
});

describe('which images the page can read', () => {
  test('its own bytes and its own address', () => {
    expect(canReadImage('blob:https://app.example.test/1')).toBe(true);
    expect(canReadImage('data:image/png;base64,AA==')).toBe(true);
    expect(canReadImage('/chart.png')).toBe(true);
  });
  test('never another site: the browser keeps its own menu there', () => {
    expect(canReadImage('https://images.example.org/cat.png')).toBe(false);
  });
});

describe('the name a saved image gets', () => {
  test('its own name', () => {
    expect(imageFileName('chart v2.png', 'blob:x', 'image/png')).toBe('chart v2.png');
    expect(imageFileName('/workspace/out/photo.jpeg', 'blob:x', 'image/jpeg')).toBe('photo.jpeg');
    expect(imageFileName('Revenue by month', 'https://app.example.test/files/revenue%20may.webp?x=1', 'image/webp')).toBe('revenue may.webp');
  });
  test('the ending follows the bytes', () => {
    expect(imageFileName('IMG_1.HEIC', 'blob:x', 'image/jpeg')).toBe('IMG_1.jpg');
  });
  test('without a name: its description, else "image"', () => {
    expect(imageFileName('Sales: Q1/Q2?', 'blob:x', 'image/svg+xml')).toBe('Sales Q1 Q2.svg');
    expect(imageFileName('', 'data:image/gif;base64,AA', 'image/gif')).toBe('image.gif');
  });
});
