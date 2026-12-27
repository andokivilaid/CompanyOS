/**
 * What a Browser account's browsers cost, through the paths every sandbox uses.
 *
 * Box time: a Platinum browser is a sandbox of a fixed size (2 vCPU, 2 GB, 10 GB
 * disk; Platinum browsers.md "Limits"). Each browser Kortix opens is one
 * `browser_account_runs` row and one compute window of workload `browser`
 * (`sandbox_id` = `run_id`): billing/services/compute-metering.ts opens it,
 * settles it every 5 minutes at the platform's compute list price, and closes
 * it, exactly as for a session's sandbox. The window opens at the browser's
 * hand-out (platinum.ts billedFrom: Platinum bills nothing of a create that never
 * handed its browser out) and stops at its pause, so Kortix charges the seconds
 * Platinum bills. A paused browser's disk is charged like a stopped
 * sandbox's (billing/services/box-disk-charges.ts). A browser Kortix never
 * recorded (a create whose answer was lost, a create that failed after its
 * sandbox ran) is charged when Kortix finds and deletes it. The window carries
 * the agent's session, so the browser's time shows in that session's costs.
 *
 * Residential proxy: Platinum bills the managed exit per byte under the
 * browser's sandbox id, in the same billing feed as every sandbox's
 * (billing/services/residential-proxy-charges.ts). {@link browserRunForSandbox}
 * finds the workspace for it.
 *
 * Shown on the account: the run durations, and the proxy bytes Platinum
 * reported for each browser just before Kortix deleted it.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { browserAccountRuns, creditAccounts } from '@kortix/db';
import { getLatestComputeSession, getOpenComputeSession } from '../../../billing/repositories/compute-sessions';
import { endComputeSession, markComputeSessionAlive, pauseComputeSession, startComputeSession } from '../../../billing/services/compute-metering';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { getSandboxTimes } from './platinum';

type RunRow = typeof browserAccountRuns.$inferSelect;

/** The reserved size of one Platinum browser. */
export const BROWSER_SPEC = { cpuCores: 2, memoryGb: 2, diskGb: 10, gpuCount: 0 } as const;

/**
 * Open the compute window of a browser that just started, or that runs again
 * after an idle pause (Platinum resumes a paused browser when a client
 * connects). `startedAt`: when Platinum starts billing it (platinum.ts billedFrom
 * for a new browser, its sandbox's restart for a wake); the window opens there.
 * Idempotent: an open window is reused. Never throws: a missed open
 * under-bills, it never blocks the browser.
 */
export async function meterBrowserOpened(run: RunRow, connectionId: string | null, startedAt: Date | null = null): Promise<void> {
  try {
    await startComputeSession({
      startedAt,
      sandboxId: run.runId,
      accountId: run.accountId,
      sessionId: run.sessionId,
      actorUserId: run.userId,
      provider: 'platinum',
      spec: BROWSER_SPEC,
      workloadType: 'browser',
      metadata: {
        browser_account_id: run.browserAccountId,
        ...(connectionId ? { connection_id: connectionId } : {}),
        platinum_browser_id: run.platinumBrowserId,
        purpose: run.purpose,
      },
    });
  } catch (error) {
    logger.warn('[browser-connector] compute window not opened', { runId: run.runId, error: String(error) });
  }
}

/** Platinum answered that the browser runs: evidence for the billing clamp (compute-liveness.ts). */
export async function meterBrowserAlive(runId: string): Promise<void> {
  await markComputeSessionAlive(runId).catch((error) =>
    logger.warn('[browser-connector] liveness stamp failed', { runId, error: String(error) }),
  );
}

/**
 * An idle timeout paused the browser: Platinum bills only its disk now, so the
 * compute window stops at `stoppedAt`, Platinum's own stop (the run stays open;
 * the next start reopens a window). Its disk while paused is charged as a
 * stopped box's (billing/services/box-disk-charges.ts).
 */
export async function meterBrowserPaused(runId: string, stoppedAt: Date | null = null): Promise<void> {
  await pauseComputeSession(runId, stoppedAt ?? undefined).catch((error) =>
    logger.warn('[browser-connector] compute window not paused; the next tick retries', { runId, error: String(error) }),
  );
}

/**
 * The browser runs (the sweep saw it): a window that an idle pause closed opens
 * again at Platinum's restart of the sandbox, not at the sweep's minute.
 */
export async function meterBrowserRunning(run: RunRow, connectionId: string | null): Promise<void> {
  if (await getOpenComputeSession(run.runId)) return;
  const times = run.platinumSandboxId ? await getSandboxTimes(run.platinumSandboxId) : null;
  await meterBrowserOpened(run, connectionId, times?.startedAt ?? null);
}

/**
 * The browser is paused (its idle timeout): its window stops at Platinum's stop.
 * A whole wake between two sweeps (an agent connected, then it idled again) is
 * found from Platinum's times, a start after the last window's end, and billed.
 */
export async function meterBrowserIdle(run: RunRow, connectionId: string | null): Promise<void> {
  const times = run.platinumSandboxId ? await getSandboxTimes(run.platinumSandboxId) : null;
  if (!(await getOpenComputeSession(run.runId))) {
    const last = await getLatestComputeSession(run.runId);
    const lastEnd = last ? Math.max(last.endedAt ? new Date(last.endedAt).getTime() : -Infinity, new Date(last.lastBilledAt).getTime()) : -Infinity;
    const missedWake = times?.startedAt && times.stoppedAt && times.startedAt.getTime() > lastEnd && times.stoppedAt > times.startedAt;
    if (!missedWake) return;
    await meterBrowserOpened(run, connectionId, times.startedAt);
  }
  await meterBrowserPaused(run.runId, times?.stoppedAt ?? null);
}

/** Close the browser's compute window. The invariant sweep closes it too, from the closed run. */
export async function meterBrowserClosed(runId: string): Promise<void> {
  await endComputeSession(runId).catch((error) =>
    logger.warn('[browser-connector] compute window not closed; the invariant sweep closes it', { runId, error: String(error) }),
  );
}

/**
 * The workspace, and the session label, behind a Platinum sandbox that is a Browser account's browser.
 * `browser_account_runs.platinum_sandbox_id` is Kortix's own sandbox→browser index.
 * TODO(platinum ask: `browser_id` and `metadata` on billing events): read the account from the event.
 */
export async function browserRunForSandbox(platinumSandboxId: string): Promise<{ accountId: string; sessionId: string } | null> {
  const [run] = await db
    .select({
      accountId: browserAccountRuns.accountId,
      sessionId: browserAccountRuns.sessionId,
      browserAccountId: browserAccountRuns.browserAccountId,
      creditAccount: creditAccounts.accountId,
    })
    .from(browserAccountRuns)
    .leftJoin(creditAccounts, eq(creditAccounts.accountId, browserAccountRuns.accountId))
    .where(eq(browserAccountRuns.platinumSandboxId, platinumSandboxId))
    .limit(1);
  if (!run) return null;
  // While charging is on, no credit account means nothing to debit: not charged, as its compute is not metered (compute-metering
  // startComputeSession). Answering it would stop the whole feed on a debit that can never land.
  if (config.KORTIX_BILLING_INTERNAL_ENABLED && !run.creditAccount) return null;
  return { accountId: run.accountId, sessionId: run.sessionId ?? `browser-account:${run.browserAccountId}` };
}

export interface BrowserAccountUsage {
  /** Seconds browsers ran on this account, open ones up to now. */
  seconds: number;
  /** Residential proxy bytes, as Platinum reported them at each close. */
  proxy_bytes: number;
}

/** Usage per account, for the accounts' rows. */
export async function usageForAccounts(browserAccountIds: readonly string[]): Promise<Map<string, BrowserAccountUsage>> {
  const out = new Map<string, BrowserAccountUsage>();
  if (browserAccountIds.length === 0) return out;
  const rows = await db
    .select({
      id: browserAccountRuns.browserAccountId,
      seconds: sql<string>`coalesce(sum(extract(epoch from (coalesce(${browserAccountRuns.closedAt}, now()) - ${browserAccountRuns.openedAt}))), 0)`,
      proxyBytes: sql<string>`coalesce(sum(${browserAccountRuns.proxyBytes}), 0)`,
    })
    .from(browserAccountRuns)
    .where(and(inArray(browserAccountRuns.browserAccountId, [...browserAccountIds])))
    .groupBy(browserAccountRuns.browserAccountId);
  // The filter names account ids, so every row has one (a session's own browser has none).
  for (const row of rows) if (row.id) out.set(row.id, { seconds: Math.max(0, Math.round(Number(row.seconds))), proxy_bytes: Number(row.proxyBytes) });
  return out;
}
