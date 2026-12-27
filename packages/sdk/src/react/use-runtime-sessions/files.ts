import { getClient } from '../../core/runtime/client';
import { getActiveRuntimeUrl } from '../../core/session/server-store/active';
import { unwrap } from './shared';
import { rankWorkspaceSearchEntry, workspaceEntryMatchesQuery } from '../../workspace-search/core';

// ============================================================================
// File Search (direct SDK call, not a hook)
// ============================================================================

interface FileIndexCacheEntry {
  files: string[];
  fetchedAt: number;
}

const MAX_RUNTIME_CACHE_ENTRIES = 16;
const DIR_SCAN_CONCURRENCY = 6;

const mentionFileIndexCache = new Map<string, FileIndexCacheEntry>();
const mentionDirScanCache = new Map<string, FileIndexCacheEntry>();
const mentionFileIndexInFlight = new Map<string, Promise<string[]>>();
const mentionDirScanInFlight = new Map<string, Promise<string[]>>();

function setBoundedCache(map: Map<string, FileIndexCacheEntry>, key: string, entry: FileIndexCacheEntry) {
  map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_RUNTIME_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function findRuntimeFiles(query: string): Promise<string[]> {
  const client = getClient();
  const runtimeKey = getActiveRuntimeUrl() ?? '';
  const normalizedQuery = query.trim();

  const readEntries = async (request: Promise<{ data?: unknown; error?: unknown }>): Promise<string[]> => {
    try {
      const result = await request;
      const entries = unwrap(result);
      if (!Array.isArray(entries)) return [];
      const normalized: string[] = [];
      for (const entry of entries) {
        if (typeof entry === 'string' && entry.length > 0) {
          normalized.push(entry);
          continue;
        }

        if (entry && typeof entry === 'object') {
          const maybePath = (entry as { path?: unknown }).path;
          const maybeType = (entry as { type?: unknown }).type;
          if (typeof maybePath === 'string' && maybePath.length > 0) {
            if (maybeType === 'directory' && !maybePath.endsWith('/')) {
              normalized.push(`${maybePath}/`);
            } else {
              normalized.push(maybePath);
            }
          }
        }
      }
      return normalized;
    } catch {
      return [];
    }
  };

  const [strictFiles, broadResults] = await Promise.all([
    readEntries(client.find.files({ query: normalizedQuery, type: 'file', limit: 80 })),
    readEntries(client.find.files({ query: normalizedQuery, limit: 80 })),
  ]);

  const fileMatches = new Set<string>();
  const directoryMatches: string[] = [];

  for (const entry of [...strictFiles, ...broadResults]) {
    if (entry.endsWith('/')) {
      directoryMatches.push(entry);
      continue;
    }
    fileMatches.add(entry);
  }

  if (fileMatches.size < 20 && normalizedQuery.length > 0 && directoryMatches.length > 0) {
    const expandedDirs = directoryMatches.slice(0, 6);
    const dirChildren = await Promise.all(
      expandedDirs.map(async (dir) => {
        const path = dir.endsWith('/') ? dir.slice(0, -1) : dir;
        const children = await readEntries(client.file.list({ path }));
        return children
          .filter((child) => !child.endsWith('/'))
          .filter((child) => workspaceEntryMatchesQuery({ path: child, name: '', isDir: false }, normalizedQuery, 'runtime-files'));
      }),
    );

    for (const group of dirChildren) {
      for (const child of group) {
        fileMatches.add(child);
      }
    }
  }

  // Root + first-level directory scan fallback for @mentions.
  // Builds a lightweight per-runtime cached index from root + first-level
  // directories (e.g. /workspace/Desktop, /workspace/test) to catch root-level
  // and substring matches that find.files(query) may miss, with concurrency cap
  // and in-flight deduplication.
  if (normalizedQuery.length > 0 && fileMatches.size < 20) {
    const now = Date.now();
    const cached = mentionDirScanCache.get(runtimeKey);
    const cacheFresh = cached && now - cached.fetchedAt < 60_000;

    let scannedFiles: string[];
    if (cacheFresh) {
      scannedFiles = cached.files;
    } else {
      let inFlight = mentionDirScanInFlight.get(runtimeKey);
      if (!inFlight) {
        inFlight = (async () => {
          const roots = await Promise.all([
            readEntries(client.file.list({ path: '/workspace' })),
            readEntries(client.file.list({ path: '' })),
          ]);
          const rootEntries = Array.from(new Set([...roots[0], ...roots[1]]));

          const fileSet = new Set<string>();
          const firstLevelDirs = rootEntries
            .filter((entry) => entry.endsWith('/'))
            .map((entry) => (entry.endsWith('/') ? entry.slice(0, -1) : entry))
            .slice(0, 80);

          for (const entry of rootEntries) {
            if (!entry.endsWith('/')) fileSet.add(entry);
          }

          const childLists = await mapWithConcurrency(
            firstLevelDirs,
            DIR_SCAN_CONCURRENCY,
            (dir) => readEntries(client.file.list({ path: dir })),
          );

          for (const children of childLists) {
            for (const child of children) {
              if (!child.endsWith('/')) fileSet.add(child);
            }
          }

          const files = Array.from(fileSet);
          setBoundedCache(mentionDirScanCache, runtimeKey, { files, fetchedAt: Date.now() });
          return files;
        })().finally(() => {
          mentionDirScanInFlight.delete(runtimeKey);
        });
        mentionDirScanInFlight.set(runtimeKey, inFlight);
      }
      scannedFiles = await inFlight;
    }

    for (const path of scannedFiles) {
      if (workspaceEntryMatchesQuery({ path, name: '', isDir: false }, normalizedQuery, 'runtime-files')) fileMatches.add(path);
    }
  }

  // Fallback index for @mentions: some backends return sparse results for
  // incremental filename fragments. Build/cache a broad per-runtime file index
  // and filter client-side to keep mention search responsive and tolerant.
  if (normalizedQuery.length > 0 && fileMatches.size < 10) {
    const now = Date.now();
    const cached = mentionFileIndexCache.get(runtimeKey);
    const cacheFresh = cached && now - cached.fetchedAt < 60_000;

    let indexedFiles: string[];
    if (cacheFresh) {
      indexedFiles = cached.files;
    } else {
      let inFlight = mentionFileIndexInFlight.get(runtimeKey);
      if (!inFlight) {
        inFlight = (async () => {
          const [indexStrict, indexBroad] = await Promise.all([
            readEntries(client.find.files({ query: '', type: 'file', limit: 2000 })),
            readEntries(client.find.files({ query: '', limit: 2000 })),
          ]);
          const indexSet = new Set<string>();
          for (const entry of [...indexStrict, ...indexBroad]) {
            if (!entry.endsWith('/')) indexSet.add(entry);
          }
          const files = Array.from(indexSet);
          setBoundedCache(mentionFileIndexCache, runtimeKey, { files, fetchedAt: Date.now() });
          return files;
        })().finally(() => {
          mentionFileIndexInFlight.delete(runtimeKey);
        });
        mentionFileIndexInFlight.set(runtimeKey, inFlight);
      }
      indexedFiles = await inFlight;
    }

    for (const path of indexedFiles) {
      if (workspaceEntryMatchesQuery({ path, name: '', isDir: false }, normalizedQuery, 'runtime-files')) fileMatches.add(path);
    }
  }

  return Array.from(fileMatches)
    .sort((a, b) =>
      rankWorkspaceSearchEntry({ path: a, name: '', isDir: false }, normalizedQuery, 'runtime-files') -
        rankWorkspaceSearchEntry({ path: b, name: '', isDir: false }, normalizedQuery, 'runtime-files') ||
      a.localeCompare(b),
    )
    .slice(0, 20);
}

