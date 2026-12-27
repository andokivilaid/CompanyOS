// Bound the latest-ended projection without sorting a session's entire history.
export const shorthands = undefined;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  // Concurrent builds wait for old transactions but do not block row writes.
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`create index concurrently if not exists session_turns_ended_time_idx
    on kortix.session_turns (session_id, ended_at desc nulls first, started_at desc nulls last)
    where state = 'ended'`);
};

export const down = false;
