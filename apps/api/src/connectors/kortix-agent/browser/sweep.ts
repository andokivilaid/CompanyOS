/**
 * The Browser connector's worker tick (worker/jobs/browser-accounts.ts), leader only:
 *
 * 1. Ended leases: an agent that never called `close` (its session ended, it
 *    crashed) or a person who left the sign-in window. An agent's browser is
 *    saved into the profile first (one an idle timeout paused is resumed for
 *    the save: Platinum saves only a running browser); a person's unfinished
 *    sign-in is not. Then the browser is deleted, and its run and compute
 *    window close.
 * 2. Open browsers: Platinum is asked about each. A running one gets a
 *    liveness stamp on its compute window (billing evidence,
 *    billing/services/compute-liveness.ts), and a window again if an idle
 *    pause had stopped it. An agent's browser that its idle timeout paused
 *    keeps its lease and its run; only its compute window stops (Platinum
 *    resumes it when the agent connects again). One Platinum no longer runs
 *    (deleted at its hard stop, failed) closes its run and window and frees
 *    the account.
 * 3. Proxy credentials: an account that still names a project secret for its custom
 *    proxy gets the credentials moved onto its own row and the secret deleted
 *    (./proxy-credentials.ts).
 * 4. Removed accounts: the account row was deleted (a person, the workspace or
 *    the Kortix account went) or revoked. Its browser and Platinum profile are
 *    deleted, then its row. So nothing signed in outlives its account.
 *
 * Every step tolerates "already gone" and leaves the row for the next tick on
 * any other failure.
 */
import { eq } from 'drizzle-orm';
import { browserAccounts } from '@kortix/db';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { clearBrowserColumns, closeAccountBrowser, closeRun, destroyPlatinumSide, openBrowserRun, sweepCandidates, updateBrowserAccountRow } from './accounts';
import { migrateLegacyProxySecrets } from './proxy-credentials';
import { getBrowser, LIVE_BROWSER_STATUSES, resumeBrowser, saveProfile, browsersConfigured } from './platinum';
import { meterBrowserAlive, meterBrowserIdle, meterBrowserRunning } from './usage';

/** How long after a lease ends the sweep keeps trying to resume a paused agent browser for its save. */
const RESUME_FOR_SAVE_GRACE_MS = 15 * 60_000;

export interface BrowserAccountsSweepResult {
  leasesEnded: number;
  browsersAlive: number;
  browsersPaused: number;
  browsersGone: number;
  accountsRemoved: number;
  proxiesMoved: number;
  errors: number;
}

export async function sweepBrowserAccounts(): Promise<BrowserAccountsSweepResult> {
  const result: BrowserAccountsSweepResult = { leasesEnded: 0, browsersAlive: 0, browsersPaused: 0, browsersGone: 0, accountsRemoved: 0, proxiesMoved: 0, errors: 0 };
  if (!browsersConfigured()) return result;
  const { expired, open, orphaned } = await sweepCandidates();
  // Older accounts kept a custom proxy's credentials in a project secret: move each onto its account and delete the secret.
  result.proxiesMoved = await migrateLegacyProxySecrets().catch((error) => {
    result.errors += 1;
    logger.warn('[browser-connector] moving proxy secrets failed; the next tick retries', { error: String(error) });
    return 0;
  });
  for (const row of expired) {
    try {
      let saved = false;
      if (row.leaseKind === 'agent' && row.platinumBrowserId && row.platinumProfileId) {
        const browser = await getBrowser(row.platinumBrowserId);
        if (browser?.status === 'paused' || browser?.status === 'resuming') {
          // An idle timeout paused it; Platinum saves only a running browser.
          const resumed = await resumeBrowser(row.platinumBrowserId).catch(() => null);
          const running = resumed?.status === 'running' || (await getBrowser(row.platinumBrowserId))?.status === 'running';
          const graceLeft = row.leaseExpiresAt && Date.now() - row.leaseExpiresAt.getTime() < RESUME_FOR_SAVE_GRACE_MS;
          if (!running && graceLeft) continue; // next tick
          // The resume and the save run the browser: their seconds are charged like any (from Platinum's restart).
          const run = running ? await openBrowserRun(row.platinumBrowserId) : null;
          if (run) await meterBrowserRunning(run, row.connectionId);
        }
        saved = await saveProfile(row.platinumBrowserId, row.platinumProfileId).then(() => true).catch(() => false);
      }
      await closeAccountBrowser(row, 'lease_ended');
      if (saved) await updateBrowserAccountRow(row.browserAccountId, { lastSavedAt: new Date() });
      result.leasesEnded += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[browser-connector] ending a lease failed; the next tick retries', { browserAccountId: row.browserAccountId, error: String(error) });
    }
  }
  for (const row of open) {
    const browserId = row.platinumBrowserId;
    if (!browserId) continue;
    try {
      const browser = await getBrowser(browserId);
      const run = await openBrowserRun(browserId);
      if (browser && LIVE_BROWSER_STATUSES.has(browser.status)) {
        if (run) {
          // Running again after an idle pause: its compute window opens again at Platinum's restart.
          if (browser.status === 'running') await meterBrowserRunning(run, row.connectionId);
          await meterBrowserAlive(run.runId);
        }
        result.browsersAlive += 1;
        continue;
      }
      if (browser?.status === 'paused' && row.leaseKind === 'agent') {
        // The idle timeout paused it: the agent keeps it (a connect resumes it); its compute stops at Platinum's stop.
        if (run) await meterBrowserIdle(run, row.connectionId);
        result.browsersPaused += 1;
        continue;
      }
      // Gone: Platinum stopped it (its hard stop, a failure; a sign-in browser has no idle timeout). Nothing to save.
      if (browser) await closeAccountBrowser(row, `browser_${browser.status}`);
      else {
        await closeRun(browserId, 'browser_gone', null);
        await clearBrowserColumns(row);
      }
      result.browsersGone += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[browser-connector] reading a browser failed; the next tick retries', { browserAccountId: row.browserAccountId, error: String(error) });
    }
  }
  for (const row of orphaned) {
    try {
      await destroyPlatinumSide(row, 'account_removed');
      await db.delete(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId));
      result.accountsRemoved += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[browser-connector] removing a deleted account’s profile failed; the next tick retries', {
        browserAccountId: row.browserAccountId,
        error: String(error),
      });
    }
  }
  return result;
}
