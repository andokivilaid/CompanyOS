// Pair the open asker index with the other arm of the board's session OR.
export const shorthands = undefined;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`create index concurrently if not exists session_pending_questions_open_surface_idx
    on kortix.session_pending_questions (surface_session_id) where answered_at is null`);
};

export const down = false;
