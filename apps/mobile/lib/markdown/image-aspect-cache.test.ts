import { beforeEach, expect, test } from 'bun:test';
import { ASPECT_CACHE_MAX, cachedImageAspect, clearImageAspectCache, rememberImageAspect } from './image-aspect-cache';

beforeEach(clearImageAspectCache);

test('a loaded image ratio comes back for the same URI, and a miss is null', () => {
  rememberImageAspect('https://example.com/a.png', 1.5);
  expect(cachedImageAspect('https://example.com/a.png')).toBe(1.5);
  expect(cachedImageAspect('https://example.com/b.png')).toBeNull();
});

test('an unusable ratio is not saved', () => {
  rememberImageAspect('a', 0);
  rememberImageAspect('b', Number.NaN);
  rememberImageAspect('c', Number.POSITIVE_INFINITY);
  expect([cachedImageAspect('a'), cachedImageAspect('b'), cachedImageAspect('c')]).toEqual([null, null, null]);
});

test('past the cap the least recently used URI goes; a read counts as a use', () => {
  for (let i = 0; i < ASPECT_CACHE_MAX; i++) rememberImageAspect(`u${i}`, 1 + i);
  // u0 is the oldest write, but this read makes u1 the least recently used.
  expect(cachedImageAspect('u0')).toBe(1);
  rememberImageAspect('new', 2);
  expect(cachedImageAspect('u1')).toBeNull();
  expect(cachedImageAspect('u0')).toBe(1);
  expect(cachedImageAspect('new')).toBe(2);
});
