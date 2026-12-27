import { logger } from '../../lib/logger';
import { loadOneTreeRecovery } from '../../projects/surface';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

/**
 * Switches to one tree whose process stopped (projects/one-tree/recover.ts):
 * every minute, each one past its lease is undone, or finished when its flag
 * is stored. One indexed read of a table that is empty but for running
 * switches; the retries and the lease live in the database.
 */
const TICK_MS = 60_000;

const recovery = leaderTimer(
  async () => {
    try {
      await runWorkerTick('one-tree-switch', async () => (await loadOneTreeRecovery()).runOneTreeSwitchTick());
    } catch (err) {
      logger.error('[one-tree] tick failed', { error: err instanceof Error ? err.name : typeof err });
    }
    return TICK_MS;
  },
  { name: 'one-tree-switch' },
);

export const startOneTreeSwitch = recovery.start;
export const stopOneTreeSwitch = recovery.stop;
