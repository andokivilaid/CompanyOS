import { CONFIG_VERSION_HASH_MAX_BYTES, type ConfigVersionFile } from '@kortix/api-contract';
import { createHash } from 'node:crypto';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import type { ConfigTreeEntry } from '../config-source/types';

const READ_CONCURRENCY = 8;
/** A listed size, or null when the listing names none. */
const listedSize = (entry: ConfigTreeEntry) => (entry.size !== null && Number.isFinite(entry.size) ? entry.size : null);

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * The paths of `listed` (in byte order) whose listed sizes fit in
 * `CONFIG_VERSION_HASH_MAX_BYTES`, taken in order: a file that does not fit in
 * what is left is passed over, and a later one that fits is still taken. A
 * file the listing names no size for is never taken: its read could not be
 * counted.
 */
function filesToHash(listed: readonly ConfigTreeEntry[]): Set<string> {
  const taken = new Set<string>();
  let left = CONFIG_VERSION_HASH_MAX_BYTES;
  for (const entry of listed) {
    const size = listedSize(entry);
    if (size === null || size > left) continue;
    left -= size;
    taken.add(entry.path);
  }
  return taken;
}

/** Hashes are optional metadata: spend at most five seconds on content reads,
 * then return the remaining listing unchanged with null hashes. A request
 * cancellation or a storage failure still rejects; only this budget is optional.
 */
export async function hashVersionFiles(listed: readonly ConfigTreeEntry[], read: (path: string, signal: AbortSignal) => Promise<Uint8Array>, signal: AbortSignal): Promise<ConfigVersionFile[]> {
  signal.throwIfAborted();
  const budget = new AbortController();
  const timeout = setTimeout(() => budget.abort(), 5_000);
  const readSignal = AbortSignal.any([signal, budget.signal]);
  const hashed = filesToHash(listed);
  try {
    return await mapWithConcurrency(listed, READ_CONCURRENCY, async (entry): Promise<ConfigVersionFile> => {
      signal.throwIfAborted();
      const omitted = { path: entry.path, sha256: null, size: listedSize(entry), mode: entry.mode ?? null };
      if (!hashed.has(entry.path) || budget.signal.aborted) return omitted;
      try {
        const bytes = await read(entry.path, readSignal);
        return { ...omitted, sha256: sha256(bytes), size: bytes.byteLength };
      } catch (err) {
        signal.throwIfAborted();
        if (budget.signal.aborted && err === readSignal.reason) return omitted;
        throw err;
      }
    });
  } finally {
    clearTimeout(timeout);
  }
}
