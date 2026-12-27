import { expect, test } from 'bun:test';
import { failureLevel } from './tick';

test('a store that does not answer is a failure only when it stays away; an unexpected error is one at once', () => {
  expect([1, 2, 3, 9].map((n) => failureLevel('storage_unavailable', n))).toEqual(['info', 'info', 'warn', 'warn']);
  expect(failureLevel('repository_unavailable', 1)).toBe('info');
  expect(failureLevel('unexpected', 1)).toBe('warn');
  // A person acts on it in the workspace; the sync did its part.
  expect(failureLevel('push_rejected', 40)).toBe('info');
});
