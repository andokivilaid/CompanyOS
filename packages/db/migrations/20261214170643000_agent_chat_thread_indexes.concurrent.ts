// Decoupled Agent chat: one thread of a chat in order, and the worker of a thread.
export const shorthands = undefined;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = (pgm) => {
  pgm.noTransaction();
  // Concurrent builds wait for old transactions but do not block row writes.
  pgm.sql(`set lock_timeout = '180s'`);
  pgm.sql(`set statement_timeout = '30min'`);
  pgm.sql(`create index concurrently if not exists idx_agent_chat_messages_thread
    on kortix.agent_chat_messages using btree (chat_id, thread_root_id, seq)
    where thread_root_id is not null`);
  pgm.sql(`create index concurrently if not exists idx_agent_chat_runs_thread
    on kortix.agent_chat_runs using btree (chat_id, thread_root_id)
    where thread_root_id is not null`);
};

export const down = false;
