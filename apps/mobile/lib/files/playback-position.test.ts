import { expect, test } from 'bun:test';

import { playbackPosition, rememberPlayback } from './playback-position';

test('a video goes on where it stopped, and starts over near either end', () => {
  rememberPlayback('a', 12, 60);
  expect(playbackPosition('a')).toBe(12);
  rememberPlayback('a', 59.5, 60);
  expect(playbackPosition('a')).toBe(0);
  rememberPlayback('a', 1, 60);
  expect(playbackPosition('a')).toBe(0);
  // Not known yet: the length does not cut it.
  rememberPlayback('a', 5, 0);
  expect(playbackPosition('a')).toBe(5);
  rememberPlayback(undefined, 9, 60);
  expect(playbackPosition(undefined)).toBe(0);
});
