/**
 * The platform connectors (`kortix`, `kortix_toolbox`) are in every project,
 * but a project whose connectors never synced (no kortix.yaml, or no sync
 * since it was created) has no row for them yet. The first call that finds
 * one missing syncs it once and calls again; the rules read (the connector's
 * Rules tab), the connector list and the agent access view sync a missing one
 * before they read. Only a process that serves the API can make the `kortix`
 * row: its tool list is the route registry, which the worker never installs,
 * so the connector sweep skips it (`sync.ts`). Prod 2026-12-10: 4 of 6
 * workspaces had no `kortix` row, and an agent's Agents and Kortix API views
 * showed a loading skeleton forever.
 *
 * Kortix's own agent connectors (Browser, Vault, Payments) take their actions
 * from this release's code, and a project's stored list is refreshed by the
 * connector sweep, which runs on its own clock: a tool a release adds is
 * `action_not_found` until then (dev 2026-12-07: `kortix-browser
 * wait_captcha` refused in 2 of 3 runs minutes after its deploy). A call that
 * names an action such a connector lacks syncs that connector once (its
 * stored hash covers the code catalog, so a release's new tool materializes)
 * and calls again. One sync refreshes every action of the connector, so a
 * connector whose sync left the action missing is not synced again for 5
 * minutes in that project, whatever action is named.
 */
import { connectors } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import type { CallResult } from '../gateway';
import { KORTIX_CONNECTOR_SLUG } from '../../iam/kortix-rules';
import { TOOLBOX_CONNECTOR_SLUG, isPerCallerConnectorSlug } from './host';

const PLATFORM_SLUGS: ReadonlySet<string> = new Set([KORTIX_CONNECTOR_SLUG, TOOLBOX_CONNECTOR_SLUG]);
const RETRY_AFTER_MS = 5 * 60_000;
// replica-local: projects whose platform sync left a row missing, not synced again until the time.
const failedUntil = new Map<string, number>();
// replica-local: `<project>:<slug>` whose sync left a named action missing, not synced again until the time.
// Keyed by connector, not by the caller's action name, so it holds at most one entry per project and connector.
const actionMissingUntil = new Map<string, number>();

export function isPlatformConnectorSlug(slug: string): boolean {
  return PLATFORM_SLUGS.has(slug);
}

/** True when `rows`, one project's connector rows, have no `kortix` row. */
export function lacksKortixConnector(rows: ReadonlyArray<{ slug: string }>): boolean {
  return !rows.some((row) => row.slug === KORTIX_CONNECTOR_SLUG);
}

// replica-local: the platform sync running per `<project>:<slugs>`; a concurrent read of the same project waits for it.
const inFlight = new Map<string, Promise<void>>();

/**
 * Syncs the platform connectors the project has no row for. A sync that
 * leaves one missing, or throws, waits 5 minutes. Never throws: a read that
 * calls it answers with the rows there are.
 */
export async function ensurePlatformConnectors(projectId: string, slugs: readonly string[] = [...PLATFORM_SLUGS]): Promise<void> {
  if ((failedUntil.get(projectId) ?? 0) > Date.now()) return;
  // The `kortix` tool list is the route registry: a process without it (the
  // worker) cannot make that row, so it does not try.
  const { kortixToolsReady } = await import('./kortix');
  const wanted = [...new Set(slugs)]
    .filter((slug) => PLATFORM_SLUGS.has(slug) && (slug !== KORTIX_CONNECTOR_SLUG || kortixToolsReady()))
    .sort();
  if (wanted.length === 0) return;
  const key = `${projectId}:${wanted.join(',')}`;
  const running = inFlight.get(key);
  if (running) return running;
  const run = syncMissingPlatformConnectors(projectId, wanted)
    .catch((error) => {
      failedUntil.set(projectId, Date.now() + RETRY_AFTER_MS);
      logger.warn('[connectors] platform connector sync failed', { projectId, error: error instanceof Error ? error.message : String(error) });
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function syncMissingPlatformConnectors(projectId: string, slugs: readonly string[]): Promise<void> {
  const present = async () =>
    new Set(
      (
        await db
          .select({ slug: connectors.slug })
          .from(connectors)
          .where(and(eq(connectors.projectId, projectId), inArray(connectors.slug, [...slugs])))
      ).map((row) => row.slug),
    );
  const have = await present();
  const wanted = slugs.filter((slug) => !have.has(slug));
  if (wanted.length === 0) return;
  const { syncProjectConnectors } = await import('../sync');
  // A read makes the row: create it and change nothing else (no removals).
  await syncProjectConnectors(projectId, '', { onlySlugs: new Set(wanted), materializeOnly: true });
  const after = await present();
  if (wanted.some((slug) => !after.has(slug))) failedUntil.set(projectId, Date.now() + RETRY_AFTER_MS);
  else failedUntil.delete(projectId);
}

export async function withPlatformConnector(
  projectId: string,
  accountId: string,
  connectorSlug: string,
  call: () => Promise<CallResult>,
  actionPath?: string,
): Promise<CallResult> {
  const first = await call();
  if (PLATFORM_SLUGS.has(connectorSlug)) {
    if (first.status !== 'denied' || (first.reason !== 'connector_not_found' && first.reason !== 'action_not_found')) return first;
    const { syncProjectConnectors } = await import('../sync');
    await syncProjectConnectors(projectId, accountId, { onlySlugs: new Set([connectorSlug]) });
    return call();
  }
  // A Kortix agent connector the project has, missing an action this release's code has.
  if (!isPerCallerConnectorSlug(connectorSlug) || first.status !== 'denied' || first.reason !== 'action_not_found') return first;
  const key = `${projectId}:${connectorSlug}`;
  if ((actionMissingUntil.get(key) ?? 0) > Date.now()) return first;
  const { syncProjectConnectors } = await import('../sync');
  // The declared slug may be either spelling of the reserved one (`kortix-browser`, `kortix_browser`).
  await syncProjectConnectors(projectId, accountId, { onlySlugs: new Set([connectorSlug, connectorSlug.replace(/-/g, '_'), connectorSlug.replace(/_/g, '-')]) });
  const again = await call();
  if (again.status === 'denied' && again.reason === 'action_not_found') {
    const now = Date.now();
    for (const [k, until] of actionMissingUntil) if (until <= now) actionMissingUntil.delete(k);
    actionMissingUntil.set(key, now + RETRY_AFTER_MS);
  } else actionMissingUntil.delete(key);
  return again;
}
