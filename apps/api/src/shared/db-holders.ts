/**
 * Who holds the request pool's connections when it saturates.
 *
 * A request's `db` time includes its wait for a connection, and work outside a
 * request logs no timing at all, so neither says what holds the connections.
 *
 * Every operation that takes a connection (a statement, or a transaction from
 * BEGIN to COMMIT) registers here with the work that issued it. When at least
 * `POOL_SIZE` operations have each been in flight for `HELD_MS`, every
 * connection is taken or queued for: one warn line per `LOG_EVERY_MS` names
 * the operations in flight, oldest first. The oldest hold the connections; the
 * newer ones wait behind them.
 */
import { DEFAULT_DB_POOL_MAX } from '@kortix/db/connection-defaults';
import type { DbOperationKind } from '@kortix/db';
import { config } from '../config';
import { logger } from '../lib/logger';
import { getRequestContext, runOutsideRequestContext } from '../lib/request-context';
import { currentInboundAuditScope } from './audit-scope';
import { API_INSTANCE } from './instance';

/** The main pool's size, read as `@kortix/db` reads it. */
export const POOL_SIZE = Number.parseInt(config.DB_POOL_MAX, 10) || DEFAULT_DB_POOL_MAX;
/** An operation in flight this long has a connection or waits for one (the `db_pool_wait_suspected` bound). */
const HELD_MS = 1_000;
const LOG_EVERY_MS = 30_000;
/** Holder groups in one line: enough to name every connection of the pool. */
const MAX_GROUPS = 10;

interface Operation {
  label: string;
  kind: DbOperationKind;
  startedAt: number;
}

interface HolderGroup {
  label: string;
  kind: DbOperationKind;
  n: number;
  oldest_ms: number;
}

interface DbHoldersDeps {
  poolSize: number;
  now: () => number;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

export function createDbHolders({ poolSize, now, warn }: DbHoldersDeps) {
  // replica-local: the operations of this process's own pool; another replica's are another pool.
  const operations = new Set<Operation>();
  let loggedAt = Number.NEGATIVE_INFINITY;

  const logIfSaturated = (at: number) => {
    if (operations.size < poolSize || at - loggedAt < LOG_EVERY_MS) return;
    const held = [...operations].filter((op) => at - op.startedAt >= HELD_MS).length;
    if (held < poolSize) return;
    loggedAt = at;
    const groups = new Map<string, HolderGroup>();
    for (const op of operations) {
      const key = `${op.kind} ${op.label}`;
      const age = Math.round(at - op.startedAt);
      const group = groups.get(key);
      if (group) {
        group.n += 1;
        group.oldest_ms = Math.max(group.oldest_ms, age);
      } else {
        groups.set(key, { label: op.label, kind: op.kind, n: 1, oldest_ms: age });
      }
    }
    const holders = [...groups.values()].sort((a, b) => b.oldest_ms - a.oldest_ms).slice(0, MAX_GROUPS);
    warn('[db-pool] saturated', {
      pool_size: poolSize,
      inflight: operations.size,
      held,
      oldest_ms: holders[0]?.oldest_ms ?? 0,
      holders,
    });
  };

  return {
    /** Register one operation; the returned function settles it (idempotent). A nested one takes no connection. */
    track(label: string, kind: DbOperationKind): () => void {
      if (kind === 'nested') return () => {};
      const op: Operation = { label, kind, startedAt: now() };
      operations.add(op);
      logIfSaturated(op.startedAt);
      return () => {
        operations.delete(op);
      };
    },
  };
}

/**
 * The work that issues an operation: `METHOD /route/:template`, a WebSocket upgrade's class, `worker:<job>`,
 * `unrouted request` (a preview or App origin, a probe, a path no route matches), or `background`. Never the
 * request path: it carries names and link credentials.
 *
 * ponytail: an API call the `kortix` connector runs in process (shared/in-process-caller.ts) shares its caller's
 * scope, so its label has the caller's METHOD. Give that call its own scope if the line misleads.
 */
export function holderLabel(): string {
  const scope = currentInboundAuditScope();
  if (scope?.route) return scope.entrypoint === 'http' ? `${scope.method} ${scope.route}` : scope.route;
  return getRequestContext() ? 'unrouted request' : 'background';
}

const dbHolders = createDbHolders({
  poolSize: POOL_SIZE,
  now: () => performance.now(),
  // Outside the request scope: the line must not carry the fields of whichever request happened to trigger it.
  warn: (message, fields) => runOutsideRequestContext(() => logger.warn(message, { ...fields, instance: API_INSTANCE })),
});

/** The request pool's `onQuery` hook: register one operation under the work that issues it. */
export function trackDbOperation(kind: DbOperationKind): () => void {
  return dbHolders.track(holderLabel(), kind);
}
