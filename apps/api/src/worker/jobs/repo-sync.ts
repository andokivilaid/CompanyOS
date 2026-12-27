import { logger } from '../../lib/logger';
import { runRepoSyncTick } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * GitHub sync (projects/repo-sync/tick.ts): every 20 s, each workspace with
 * the sync on is asked whether its repository, config or `/Project` moved,
 * and synced when one did. What both sides held last, the retries and the
 * lease of a running pass live in the database, never in leader memory.
 */
const TICK_MS = 20_000;

// Serial ticks, one chain per leadership term (shared/leader-timer.ts).
const sync = leaderTimer(
  async () => {
    try {
      await runWorkerTick('repo-sync', () => runRepoSyncTick());
    } catch (err) {
      logger.error('[repo-sync] tick failed', { error: err instanceof Error ? err.name : typeof err });
    }
    return TICK_MS;
  },
  { name: 'repo-sync' },
);

export const startRepoSync = sync.start;
export const stopRepoSync = sync.stop;
