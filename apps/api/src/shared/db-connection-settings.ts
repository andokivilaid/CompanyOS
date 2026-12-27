/**
 * Are the settings a pool asks for in force on its connections?
 *
 * `createDb` sends `statement_timeout`, and the audit pool `lock_timeout`, as
 * startup parameters of the connection. A pooler between the API and
 * PostgreSQL decides which of them it passes on, and says nothing about one it
 * drops: the statement limit that keeps a hung query from holding a pooled
 * connection is then a comment, not a limit. So every process reads its own
 * connections once at boot and logs the answer.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '@kortix/db';
import { logger } from '../lib/logger';

export interface ConnectionSetting {
  name: string;
  wanted: string;
  /** What the server holds for this connection, in the setting's own unit; null when it does not know the setting. */
  actual: string | null;
}

/** Every setting the pool of `database` asks for, with the value one of its connections has. */
export async function readConnectionSettings(database: Database): Promise<ConnectionSetting[]> {
  const wanted = Object.entries(database.$client.options.connection ?? {}).filter(([name]) => name !== 'application_name');
  if (wanted.length === 0) return [];
  const names = sql.join(wanted.map(([name]) => sql`${name}`), sql`, `);
  const rows = [...(await database.execute<{ name: string; setting: string }>(sql`select name, setting from pg_settings where name in (${names})`))];
  const held = new Map(rows.map((row) => [row.name, row.setting]));
  return wanted.map(([name, value]) => ({ name, wanted: String(value), actual: held.get(name) ?? null }));
}

/** Log, once per pool, whether its settings are in force. Never throws: a failed read is logged and boot goes on. */
export async function reportConnectionSettings(pools: Record<string, Database>): Promise<void> {
  for (const [pool, database] of Object.entries(pools)) {
    try {
      const settings = await readConnectionSettings(database);
      const dropped = settings.filter((setting) => setting.actual !== setting.wanted);
      const fields = { pool, settings: settings.map(({ name, wanted, actual }) => `${name}: wanted ${wanted}, has ${actual ?? 'nothing'}`) };
      if (dropped.length > 0) logger.warn('[db] a connection setting is not in force', fields);
      else logger.info('[db] connection settings are in force', fields);
    } catch (error) {
      logger.info('[db] connection settings could not be read', { pool, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
