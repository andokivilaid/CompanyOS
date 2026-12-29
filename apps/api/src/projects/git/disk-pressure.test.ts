import { expect, test } from 'bun:test';
import { withCacheLease } from '../../shared/cache-leases';
import { retryAfterDiskFull } from './disk-pressure';

test('quota exhaustion reclaims once, retries the actual read, and returns its result', async () => {
  let used = 9;
  let attempts = 0;
  let reclaimed = 0;
  const result = await retryAfterDiskFull(async () => {
    attempts++;
    if (used + 2 > 10) throw Object.assign(new Error('quota full'), { code: 'ENOSPC' });
    used += 2;
    return 'verified-read';
  }, async () => { reclaimed++; used = 0; });
  expect(result).toBe('verified-read');
  expect(attempts).toBe(2);
  expect(reclaimed).toBe(1);
});

test('a persistent disk failure still refuses the read after exactly one retry', async () => {
  let attempts = 0;
  await expect(retryAfterDiskFull(async () => {
    attempts++;
    throw new Error('fatal: No space left on device');
  }, async () => {})).rejects.toThrow('No space left on device');
  expect(attempts).toBe(2);
});

test('an authorization failure never reclaims or retries', async () => {
  let reclaimed = 0;
  await expect(retryAfterDiskFull(async () => { throw new Error('access denied'); }, async () => { reclaimed++; })).rejects.toThrow('access denied');
  expect(reclaimed).toBe(0);
});


test('nested production retry boundaries share one retry allowance', async () => {
  let attempts = 0;
  let reclaimed = 0;
  const reclaim = async () => { reclaimed++; };
  await expect(retryAfterDiskFull(() => retryAfterDiskFull(async () => {
    attempts++;
    throw Object.assign(new Error('quota full'), { code: 'ENOSPC' });
  }, reclaim), reclaim)).rejects.toThrow('quota full');
  expect(attempts).toBe(2);
  expect(reclaimed).toBe(1);
});


test('sequential stages of one read share the enclosing retry allowance', async () => {
  let reclaimed = 0;
  let attempts = 0;
  const reclaim = async () => { reclaimed++; };
  await expect(withCacheLease('/synthetic/staged-read', async () => {
    await retryAfterDiskFull(async () => {
      attempts++;
      if (attempts === 1) throw new Error('ENOSPC');
    }, reclaim);
    await retryAfterDiskFull(async () => { throw new Error('ENOSPC'); }, reclaim);
  })).rejects.toThrow('ENOSPC');
  expect(reclaimed).toBe(1);
  expect(attempts).toBe(2);
});
