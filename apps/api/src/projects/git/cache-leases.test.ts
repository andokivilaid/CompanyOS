import { expect, test } from 'bun:test';
import { cachePathInUse, deleteIdleCachePath, withCacheLease, withCacheLeaseScope } from '../../shared/cache-leases';

test('nested and parallel readers protect the path until the last reader ends', async () => {
  const path = '/synthetic/lease';
  await withCacheLease(path, async () => {
    await withCacheLease(path, async () => expect(await deleteIdleCachePath(path, async () => {})).toBe(false));
    expect(cachePathInUse(path)).toBe(true);
  });
  expect(await deleteIdleCachePath(path, async () => {})).toBe(true);
});

test('a request keeps a path leased between separate git calls and releases on failure', async () => {
  const path = '/synthetic/request';
  await expect(withCacheLeaseScope(async () => {
    await withCacheLease(path, async () => {});
    expect(await deleteIdleCachePath(path, async () => {})).toBe(false);
    throw new Error('request ended');
  })).rejects.toThrow('request ended');
  expect(cachePathInUse(path)).toBe(false);
});

test('a reader arriving during deletion waits until removal finishes', async () => {
  const path = '/synthetic/deleting';
  const gate = Promise.withResolvers<void>();
  const deletion = deleteIdleCachePath(path, () => gate.promise);
  let started = false;
  const reader = withCacheLease(path, async () => { started = true; });
  await Promise.resolve();
  expect(started).toBe(false);
  gate.resolve();
  expect(await deletion).toBe(true);
  await reader;
  expect(started).toBe(true);
  expect(cachePathInUse(path)).toBe(false);
});


test('background work keeps its lease after its request ends without leaking inherited scope', async () => {
  const path = '/synthetic/background';
  const gate = Promise.withResolvers<void>();
  let background: Promise<void> = Promise.resolve();
  await withCacheLeaseScope(async () => {
    background = withCacheLease(path, async () => {
      await gate.promise;
      expect(await deleteIdleCachePath(path, async () => {})).toBe(false);
      await withCacheLease('/synthetic/later', async () => {});
    });
  });
  expect(await deleteIdleCachePath(path, async () => {})).toBe(false);
  gate.resolve();
  await background;
  expect(cachePathInUse(path)).toBe(false);
  expect(cachePathInUse('/synthetic/later')).toBe(false);
});
