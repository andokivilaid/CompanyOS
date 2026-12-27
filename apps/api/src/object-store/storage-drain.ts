import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { config } from '../config';

type Scope = { active: boolean; phase: string; pending: Set<Promise<unknown>> };
const writes = new AsyncLocalStorage<Scope>();

function unavailable(): never {
  throw new HTTPException(503, {
    res: Response.json({ code: 'storage_draining', message: 'Storage is switching. Retry shortly.' }, {
      status: 503, headers: { 'Retry-After': '30', 'Cache-Control': 'no-store' },
    }),
  });
}

function checkPhase(phase: string, signing: boolean) {
  const backend = config.KORTIX_STORAGE_BACKEND === 's3' ? 's3' : 'supabase';
  if (phase === backend || (phase === 'drain-signing' && backend === 'supabase' && !signing)) return;
  unavailable();
}

/**
 * A phase update waits for every admission to register its token. Once paused,
 * wait for all storage_inflight: rows to disappear before switching stores.
 * A crashed process leaves its token behind for explicit reconciliation.
 * No database connection is held for the duration of a network upload.
 */
export async function withStorageWrite<T>(action: () => Promise<T>, signing = false): Promise<T> {
  if (config.KORTIX_STORAGE_DRAIN !== 'enabled') return action();
  const parent = writes.getStore();
  if (parent?.active) {
    checkPhase(parent.phase, signing);
    const pending = Promise.resolve().then(action);
    parent.pending.add(pending);
    try {
      return await pending;
    } finally {
      parent.pending.delete(pending);
    }
  }

  const { db, withDbTransaction } = await import('../shared/db');
  const token = 'storage_inflight:' + randomUUID();
  const phase = await withDbTransaction(async () => {
    const [row] = await db.execute(sql`
      SELECT value #>> '{}' AS phase FROM kortix.platform_settings
      WHERE key = 'storage_write_phase' FOR SHARE
    `);
    if (typeof row?.phase !== 'string') unavailable();
    checkPhase(row.phase, signing);
    await db.execute(sql`
      INSERT INTO kortix.platform_settings (key, value)
      VALUES (${token}, jsonb_build_object('phase', ${row.phase}::text, 'signing', ${signing}::boolean))
    `);
    return row.phase;
  });
  const scope: Scope = { active: true, phase, pending: new Set() };
  try {
    return await writes.run(scope, action);
  } finally {
    // Promise.all may reject while sibling uploads are still completing.
    while (scope.pending.size) await Promise.allSettled([...scope.pending]);
    scope.active = false;
    await db.execute(sql`DELETE FROM kortix.platform_settings WHERE key = ${token}`);
  }
}
