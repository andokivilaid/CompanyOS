import { cacheRetryBudget } from '../../shared/cache-leases';
import { mkdir, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '../../lib/logger';

const MIN_FREE_BYTES = 256 * 1024 * 1024;

export function isDiskFull(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === 'ENOSPC') return true;
  return /ENOSPC|No space left on device/i.test(error.message) ||
    ('stderr' in error && typeof error.stderr === 'string' && /No space left on device|ENOSPC/i.test(error.stderr));
}

// replica-local: a retry budget belongs to one asynchronous operation.
const retries = cacheRetryBudget;

/** Retry exactly once, only after reclaiming disposable cache, never bypass a failed read. */
export async function retryAfterDiskFull<T>(run: () => Promise<T>, reclaim: () => Promise<unknown>): Promise<T> {
  const budget = retries.getStore() ?? { used: false };
  return retries.run(budget, async () => {
    try { return await run(); }
    catch (error) {
      if (!isDiskFull(error) || budget.used) throw error;
      budget.used = true;
      logger.error('[git-cache] disk full; reclaiming idle repositories before one retry');
      await reclaim();
      return run();
    }
  });
}

/** Probe the filesystem that actually holds the git cache, including on cold boot. */
export async function gitCacheDiskPressure(root: string): Promise<{ freeBytes: number; minimumBytes: number; pressured: boolean }> {
  await mkdir(dirname(root), { recursive: true });
  const fs = await statfs(dirname(root));
  const freeBytes = fs.bavail * fs.bsize;
  return { freeBytes, minimumBytes: MIN_FREE_BYTES, pressured: freeBytes < MIN_FREE_BYTES };
}
