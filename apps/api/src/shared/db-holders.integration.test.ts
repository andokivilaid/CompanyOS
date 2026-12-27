// DB suite: the API's real pool (`shared/db.ts`) reports to the pool-holder log.
import { expect, spyOn, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { db } from './db';
import { POOL_SIZE } from './db-holders';

const warn = spyOn(logger, 'warn');
const saturated = () => warn.mock.calls.filter(([message]) => message === '[db-pool] saturated').map(([, fields]) => fields);

/** Hold `n` connections past the 1 s bound, each in a statement inside a savepoint, then run one more read. */
async function readWhileHolding(n: number): Promise<void> {
  const held = Array.from({ length: n }, () =>
    db.transaction((tx) => tx.transaction((savepoint) => savepoint.execute(sql`select pg_sleep(1.3)`))),
  );
  await Bun.sleep(1_100);
  await db.execute(sql`select 1`);
  await Promise.all(held);
}

test('half a pool held by transactions is silent; a full pool logs its holders', async () => {
  await readWhileHolding(POOL_SIZE / 2);
  expect(saturated()).toEqual([]);

  await readWhileHolding(POOL_SIZE);
  expect(saturated()).toEqual([
    expect.objectContaining({
      pool_size: POOL_SIZE,
      held: POOL_SIZE,
      holders: [
        expect.objectContaining({ label: 'background', kind: 'transaction', n: POOL_SIZE }),
        expect.objectContaining({ label: 'background', kind: 'statement', n: 1 }),
      ],
    }),
  ]);
});
