import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;
const SIGNATURE_SQL = readFileSync(join(import.meta.dir, 'schema-signature.sql'), 'utf8');

describe.skipIf(!databaseUrl)('schema-signature.sql ignores runtime-managed storage', () => {
  const runtimeTables = ['audit_events_legacy', 'audit_events_legacy_retired', 'timeline_frames_p199901', 'timeline_actions_p199901', 'timeline_audio_p199901', 'workspace_events_p19990104'];
  const tables = ['audit_events_p19990104', 'audit_events_p_declared', 'timeline_frames_p_declared', 'audit_events', 'audit_events_default', ...runtimeTables];
  let client: pg.Client;
  const signature = async () => {
    const results = (await client.query(SIGNATURE_SQL)) as unknown as Array<{ rows: Array<Record<string, string>> }>;
    return results.flatMap((r) => r.rows.map((row) => Object.values(row)[0]!)).join('\n');
  };

  beforeAll(async () => {
    client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    // The DB suite runner supplies a migrated database. Hide its schema only
    // inside this transaction; rollback restores every migration-owned object.
    await client.query(`BEGIN;
      ALTER SCHEMA kortix RENAME TO schema_signature_original;
      CREATE SCHEMA kortix;
      SET LOCAL search_path = public;`);
    for (const t of tables) {
      await client.query(
        `CREATE TABLE kortix.${t} (id integer PRIMARY KEY, at timestamptz NOT NULL);
         CREATE INDEX ${t}_at_idx ON kortix.${t} (at);`,
      );
    }
  });

  afterAll(async () => {
    await client.query('ROLLBACK');
    await client.end();
  });

  test('a weekly partition name adds no COL, IDX or CON line; a declared table named alike still does', async () => {
    const sig = await signature();
    expect(sig).not.toContain('audit_events_p19990104');
    expect(sig).toContain('COL|audit_events_p_declared.id|');
    expect(sig).toContain('IDX|audit_events_p_declared_at_idx|');
    expect(sig).toContain('CON|kortix.audit_events_p_declared|audit_events_p_declared_pkey|');
  });

  test('retired legacy storage and dated runtime tables do not change the signature', async () => {
    const before = await signature();
    for (const table of runtimeTables) {
      expect(before).not.toContain(table);
    }
    expect(before).toContain('COL|audit_events.id|');
    expect(before).toContain('COL|audit_events_default.id|');
    expect(before).toContain('COL|timeline_frames_p_declared.id|');
    expect(before).toContain('IDX|timeline_frames_p_declared_at_idx|');
    expect(before).toContain('CON|kortix.timeline_frames_p_declared|');
    await client.query('DROP TABLE kortix.audit_events_legacy, kortix.audit_events_legacy_retired');
    expect(await signature()).toBe(before);
    await client.query('ALTER TABLE kortix.audit_events ADD COLUMN regression text');
    expect(await signature()).not.toBe(before);
  });
});
