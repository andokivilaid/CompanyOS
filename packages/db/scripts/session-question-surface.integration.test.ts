import { expect, test } from 'bun:test';
import pg from 'pg';

// The board looks up both the asking session and the session displaying the ask.
// A missing arm of the OR makes every detail read scan unrelated open questions.
test.skipIf(!process.env.TEST_DATABASE_URL)('open questions are searchable by either session id', async () => {
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ column_name: string }>(`
      select a.attname as column_name
      from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
      where i.indrelid = 'kortix.session_pending_questions'::regclass and i.indisvalid
        and pg_get_expr(i.indpred, i.indrelid) = '(answered_at IS NULL)'
    `);
    expect(rows.map(row => row.column_name)).toEqual(expect.arrayContaining(['session_id', 'surface_session_id']));
  } finally {
    await client.end();
  }
});
