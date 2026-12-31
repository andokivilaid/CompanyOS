import { expect, test } from 'bun:test';
import { authCallbackSettled, isRepeatedAuthCallback } from './callback-repeat';

test('the second delivery of a launch link is skipped, a later tap is not', () => {
  const url = 'kortix://auth/callback?code=a&state=b';
  expect(isRepeatedAuthCallback(url, 0)).toBe(false);
  expect(isRepeatedAuthCallback(url, 500)).toBe(true);
  expect(isRepeatedAuthCallback(url, 6_000)).toBe(false);
});

test('a copy that waited behind a slow exchange is still a copy', () => {
  const url = 'kortix://auth/callback?code=c&state=d';
  expect(isRepeatedAuthCallback(url, 100_000)).toBe(false);
  authCallbackSettled(url, 130_000);
  expect(isRepeatedAuthCallback(url, 130_010)).toBe(true);
});

test('a different link is always handled', () => {
  expect(isRepeatedAuthCallback('kortix://auth/callback?code=e', 200_000)).toBe(false);
  expect(isRepeatedAuthCallback('kortix://auth/callback?code=f', 200_001)).toBe(false);
});
