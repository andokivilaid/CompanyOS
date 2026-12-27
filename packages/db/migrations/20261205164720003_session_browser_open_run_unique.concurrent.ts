// Migration: session_browser_open_run_unique  (NON-TRANSACTIONAL -- CONCURRENTLY escape hatch)
//
// The CONCURRENTLY escape hatch: CREATE INDEX CONCURRENTLY cannot run inside
// a transaction. See
// 20261008012757000_gateway_logs_account_time_covering.concurrent.ts for the
// full house rules for this file class.

export const shorthands = undefined;

// One open session browser per session: a launch inserts its run with
// ON CONFLICT DO NOTHING and reads the winner's row when two agent-browser
// commands start the browser at once (connectors/kortix-agent/browser/session.ts).
// Partial: only open `session` rows are indexed, so Browser-connector runs are
// untouched.
//
// mixed-version-safe: a new index on rows only the new code writes (purpose
// 'session'); old code writes 'connect' and 'agent' rows, which the predicate
// excludes, so no old write can conflict with it.

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  // One statement per call: a multi-statement string is an implicit
  // transaction block, which defeats noTransaction().
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`
    create unique index concurrently if not exists browser_account_runs_session_open_unique
      on kortix.browser_account_runs using btree (session_id)
      where purpose = 'session' and closed_at is null
  `);
};

export const down = false;
