/**
 * Integration test (real PostgreSQL): each API process reports whether the
 * limits its pools ask for are in force on their connections.
 */
import { afterAll, expect, spyOn, test } from 'bun:test';
import { createDb, type Database } from '@kortix/db';
import { sql } from 'drizzle-orm';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { readConnectionSettings, reportConnectionSettings } from '../shared/db-connection-settings';

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '';
const pools: Database[] = [];
/** One connection, so the test changes the setting the report then reads. */
const pool = (connection?: Record<string, number>) => {
  const created = createDb(url, { max: 1, ...(connection ? { connection } : {}) });
  pools.push(created);
  return created;
};

afterAll(() => Promise.all(pools.map((created) => created.$client.end())));

test('the request pool holds the statement limit it asks for', async () => {
  const settings = await readConnectionSettings(db);
  expect(settings.map((setting) => setting.name)).toContain('statement_timeout');
  for (const setting of settings) expect(setting.actual).toBe(setting.wanted);
});

test('a limit that did not arrive is a warning; one that did is not', async () => {
  const warn = spyOn(logger, 'warn').mockImplementation(() => {});
  const info = spyOn(logger, 'info').mockImplementation(() => {});
  try {
    const kept = pool({ statement_timeout: 10_000, lock_timeout: 2_500 });
    const dropped = pool({ statement_timeout: 10_000, lock_timeout: 2_500 });
    // As behind a pooler that passes on one parameter and drops the other.
    await dropped.execute(sql`set statement_timeout = 120000`);
    await reportConnectionSettings({ kept, dropped });

    expect(info.mock.calls).toEqual([
      ['[db] connection settings are in force', { pool: 'kept', settings: ['statement_timeout: wanted 10000, has 10000', 'lock_timeout: wanted 2500, has 2500'] }],
    ]);
    expect(warn.mock.calls).toEqual([
      ['[db] a connection setting is not in force', { pool: 'dropped', settings: ['statement_timeout: wanted 10000, has 120000', 'lock_timeout: wanted 2500, has 2500'] }],
    ]);
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

test('a pool that cannot be read does not fail the boot', async () => {
  const closed = pool();
  await closed.$client.end();
  await reportConnectionSettings({ closed });
});
