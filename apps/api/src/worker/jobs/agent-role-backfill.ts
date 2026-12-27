import { logger } from '../../lib/logger';
import { bindAgentDefaultRoles } from '../../iam/agent-default-role';
import { runWorkerTick } from '../../shared/audit-scope';
import { leaderTimer } from '../../shared/leader-timer';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const RETRY_MS = 15 * 60_000;

// Leader only: Drive-style Access Plan AD86. Every agent with no role gets
// the `agent-default` role (iam/agent-default-role.ts), the reach it already
// has, in each workspace the `path_access` switch did not go through (the
// switch writes the same rows itself and marks the workspace). A workspace
// switched before that gets them once; until then an agent there with no
// role is a member (fail closed). First run one hour after the leadership
// term starts, not from the migration: an API replica of the release before
// reads any role row as a bound role, and a deploy drains the old replicas
// well inside that hour. Then daily, for the agents created with no role since.
const worker = leaderTimer(async () => {
  try {
    await runWorkerTick('agent-role-backfill', async () => {
      const written = await bindAgentDefaultRoles();
      if (written > 0) logger.info('[agent-role-backfill] gave agents with no role the agent-default role', { written });
    });
    return DAY;
  } catch (err) {
    logger.warn('[agent-role-backfill] run failed; retrying', { error: err instanceof Error ? err.message : String(err) });
    return RETRY_MS;
  }
}, { name: 'agent-role-backfill', firstDelayMs: HOUR });

export function startAgentRoleBackfillWorker(): void {
  worker.start();
}
export const stopAgentRoleBackfillWorker = worker.stop;
