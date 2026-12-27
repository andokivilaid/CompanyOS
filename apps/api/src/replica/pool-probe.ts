/**
 * `/health/ready`'s database check: one `SELECT 1` through the request pool.
 *
 * A task whose pool cannot get a connection answers every logged-in request
 * with an error, yet it kept answering readiness 200, so the load balancer kept
 * routing to it. Dev, 2026-12-07: the database pooler (session mode, 50 clients)
 * was full, the newest tasks could not connect, and their share of all traffic
 * failed for 25+ minutes. With this check such a task answers 503; the load
 * balancer stops routing to it after 3 failed checks 15 s apart and ECS
 * replaces it. A task that holds its connections answers from one of them
 * (an open idle connection serves the SELECT), so a full pooler does not take
 * the healthy tasks out.
 *
 * A busy pool is not a dead one. When every connection runs a slow statement,
 * the `SELECT 1` waits in the pool's queue and misses the bound, although the
 * pool still completes statements. Prod, 2026-12-15: slow spend reads held all
 * 6 connections of every task; the check failed on the busy tasks, ECS replaced
 * 2 of them, the new tasks met the same load and failed too, and the brownout
 * lost capacity while it lasted. So a `SELECT 1` that misses the bound only
 * fails the check when no `SELECT 1` on this process has completed for
 * `POOL_BUSY_GRACE_MS`. A `SELECT 1` that fails (the pooler refuses the
 * connection, the database is down) fails the check at once.
 *
 * Bounded: the check gives up after `POOL_PROBE_TIMEOUT_MS`, inside the load
 * balancer's 5 s health-check timeout. A `SELECT 1` that misses the bound keeps
 * running, and its completion is the evidence the next check reads. One runs at
 * a time: a check that finds one still queued waits for that one.
 */
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';

export const POOL_PROBE_TIMEOUT_MS = 2_000;

/**
 * A pool that misses the bound counts as alive this long after its last
 * completed `SELECT 1`. Under the 12-15 load a queued `SELECT 1` completed
 * within the 25 s request deadline, and the load balancer checks every 15 s, so
 * a busy pool refreshes the mark well inside this window. A pool that completes
 * nothing for this long is stuck: it fails the check, and the load balancer
 * removes it after 3 more failed checks.
 */
export const POOL_BUSY_GRACE_MS = 60_000;

type Outcome = 'answered' | 'failed' | 'slow';

/** A probe with its own state; `poolAnswers` is the one the readiness route uses. */
export function createPoolProbe(execute: () => Promise<unknown>, now: () => number = Date.now) {
  let inFlight: Promise<boolean> | null = null;
  let answeredAt: number | null = null;

  const select1 = (): Promise<boolean> => {
    inFlight ??= execute()
      .then(
        () => {
          answeredAt = now();
          return true;
        },
        () => false,
      )
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  /** True when the pool answers within the bound, or is busy but completed a `SELECT 1` within the grace. Never throws. */
  return async function poolAnswers(timeoutMs = POOL_PROBE_TIMEOUT_MS, graceMs = POOL_BUSY_GRACE_MS): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<Outcome>((resolve) => {
      timer = setTimeout(() => resolve('slow'), timeoutMs);
    });
    let outcome: Outcome;
    try {
      outcome = await Promise.race([select1().then((ok): Outcome => (ok ? 'answered' : 'failed')), slow]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (outcome !== 'slow') return outcome === 'answered';
    return answeredAt !== null && now() - answeredAt <= graceMs;
  };
}

export const poolAnswers = createPoolProbe(() => db.execute(sql`select 1`));
