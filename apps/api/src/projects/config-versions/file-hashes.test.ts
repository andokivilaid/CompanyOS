import { afterEach, expect, jest, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { hashVersionFiles } from './file-hashes';

const listed = Array.from({ length: 20 }, (_, i) => ({ path: `file-${i}.md`, type: 'file' as const, size: 4, mode: 0o644 }));
afterEach(() => jest.useRealTimers());

test('slow optional hashes stop before the request deadline and preserve every listed file', async () => {
  jest.useFakeTimers();
  const reads: string[] = [];
  const answer = hashVersionFiles(listed, async (path, signal) => {
    reads.push(path);
    if (path === listed[0]!.path) return new TextEncoder().encode('fast');
    return new Promise<Uint8Array>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, new AbortController().signal);
  // Let the first file finish and its worker take the next file.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  jest.advanceTimersByTime(5_000);
  const files = await answer;
  expect(files).toHaveLength(20);
  expect(files[0]!.sha256).toBe(createHash('sha256').update('fast').digest('hex'));
  expect(files.slice(1)).toEqual(listed.slice(1).map(({ path, size, mode }) => ({ path, size, mode, sha256: null })));
  expect(reads.length).toBeLessThan(20);
});

test('a request cancellation is not a successful partial result', async () => {
  const stop = new AbortController();
  const reason = new Error('request ended');
  const answer = hashVersionFiles(listed, async (_, signal) => new Promise<Uint8Array>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), stop.signal);
  stop.abort(reason);
  await expect(answer).rejects.toBe(reason);
});

test('a real storage failure is not hidden as an omitted hash', async () => {
  const failure = new Error('storage unavailable');
  await expect(hashVersionFiles(listed, async () => { throw failure; }, new AbortController().signal)).rejects.toBe(failure);
});
