import { AsyncLocalStorage } from 'node:async_hooks';
// A mirror is disposable only BETWEEN operations, never between their git commands.
// This process owns the replica-local cache; no other API process shares it.
export const cacheRetryBudget = new AsyncLocalStorage<{ used: boolean }>();

const scopes = new AsyncLocalStorage<{ held: Map<string, () => void>; active: boolean }>();

export async function withCacheLeaseScope<T>(run: () => Promise<T>): Promise<T> {
  const scope = { held: new Map<string, () => void>(), active: true };
  return cacheRetryBudget.run(cacheRetryBudget.getStore() ?? { used: false }, () => scopes.run(scope, async () => {
    try { return await run(); }
    finally { scope.active = false; for (const release of scope.held.values()) release(); }
  }));
}

// replica-local: leases protect only this process's disk cache.
const users = new Map<string, number>();
// replica-local: deletion gates serialize this process's disk operations.
const deleting = new Map<string, Promise<void>>();

export function cachePathInUse(path: string): boolean {
  return (users.get(path) ?? 0) > 0;
}

export function retainCachePath(path: string): () => void {
  users.set(path, (users.get(path) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (users.get(path) ?? 1) - 1;
    if (remaining) users.set(path, remaining);
    else users.delete(path);
  };
}

export async function withCacheLease<T>(path: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!path) return run();
  // Wait for a deletion already in progress before starting another reader.
  while (deleting.has(path)) await deleting.get(path);
  const scope = scopes.getStore();
  if (scope?.active && !scope.held.has(path)) scope.held.set(path, retainCachePath(path));
  const release = retainCachePath(path);
  try {
    return await cacheRetryBudget.run(cacheRetryBudget.getStore() ?? { used: false }, run);
  } finally {
    release();
  }
}

export async function deleteIdleCachePath(path: string, remove: () => Promise<void>): Promise<boolean> {
  if (cachePathInUse(path) || deleting.has(path)) return false;
  // Publish the gate synchronously, before remove can yield to a reader.
  const pending = Promise.resolve().then(remove);
  deleting.set(path, pending);
  try {
    await pending;
    return true;
  } finally {
    deleting.delete(path);
  }
}
