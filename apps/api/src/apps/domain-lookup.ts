/**
 * Which App a custom domain serves: the request router's read of
 * `kortix.app_domains`. A domain serves once its ownership is proven
 * (`connecting` or `active`), on a live App.
 *
 * Every App request on a custom domain asks this, so answers are cached per
 * process for 30 s, misses included: a hostname nobody connected costs one
 * query per 30 s, not one per request. A removed domain stops serving at the
 * edge at once (its route and certificate go); a replica that cached it may
 * still answer for up to 30 s, past the same access gate as before.
 */
import { appDomains, apps } from '@kortix/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../shared/db';
import { createSnapshotSet } from '../shared/snapshot-set';

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 10_000;
export const SERVING_DOMAIN_STATUSES = ['connecting', 'active'] as const;

// replica-local: a read-through cache of hostname -> route key, 30 s per entry.
// A stale entry costs at most 30 s of a removed domain answering on this
// replica; the edge stops sending its traffic at once.
const cache = new Map<string, { routeKey: string | null; expiresAt: number }>();

/** The route key of the App `hostname` serves, or null when it serves none. */
export async function customDomainRouteKey(hostname: string, now = Date.now()): Promise<string | null> {
  const cached = cache.get(hostname);
  if (cached && cached.expiresAt > now) return cached.routeKey;
  const [row] = await db
    .select({ routeKey: apps.routeKey })
    .from(appDomains)
    .innerJoin(apps, eq(apps.appId, appDomains.appId))
    .where(and(
      eq(appDomains.hostname, hostname),
      inArray(appDomains.status, [...SERVING_DOMAIN_STATUSES]),
      isNull(appDomains.removedAt),
      isNull(apps.deletedAt),
    ))
    .limit(1);
  if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
  const routeKey = row?.routeKey ?? null;
  cache.set(hostname, { routeKey, expiresAt: now + CACHE_TTL_MS });
  return routeKey;
}

/** Drop this process's cached answer for `hostname` (after a change to it). */
export function forgetCustomDomain(hostname: string): void {
  cache.delete(hostname);
}

/**
 * Whether `hostname` is a custom domain this deployment serves, for the
 * self-host on-demand TLS gate (edge/tls-check.ts). Every TLS handshake on a
 * name Caddy has no certificate for asks it, made-up names included, so it
 * reads a snapshot (shared/snapshot-set.ts): one query per 2 s per process at
 * most, and no rate limit that a flood could use up.
 */
// replica-local: the snapshot of serving hostnames, at most 2 s old.
export const customDomainServes = createSnapshotSet(async () => {
  const rows = await db
    .select({ hostname: appDomains.hostname })
    .from(appDomains)
    .innerJoin(apps, eq(apps.appId, appDomains.appId))
    .where(and(inArray(appDomains.status, [...SERVING_DOMAIN_STATUSES]), isNull(appDomains.removedAt), isNull(apps.deletedAt)));
  return rows.map((row) => row.hostname);
});
