// Migration: session_reached_by_others_backfill  (NON-TRANSACTIONAL -- batched data pass)
//
// batched-dml: walks over kortix.project_sessions in session_id order, 1,000
// rows per statement, each statement its own short transaction. A walk ends
// after the last row, so its number of statements is the row count / 1,000,
// rounded up, and MAX_BATCHES bounds it. A mark can make another session
// markable (a fork of a marked session), and one statement does not see the
// rows its own pass marked, so the walk repeats until a walk marks nothing:
// one walk more per level of forks, at most MAX_PASSES. Idempotent: a marked
// row is never written again, and a second run marks nothing in one walk.
//
// Marks each session that a person other than its creator can reach today,
// with the rule the API applies to a session it creates from now on
// (apps/api/src/drives/session-reach.ts `markSessionReachedAtCreate` and
// `REACHED_BY_OTHERS`, copied here as they stand on 2026-12-07; a migration
// never imports API code):
// - the session is not private;
// - a session up its chain of starters (parent_session_id, else
//   metadata.spawned_by_session, up to 32 levels) is not private or is marked;
// - the Space of the session or of a session up its chain is a `project` Space,
//   a Space another person created, or one with another person as a member;
// - the chain goes on past 32 levels;
// - outside senders prompt it (metadata.source: email, telegram, discord, phone);
// - it is a fork (metadata.forkedFromSessionId) of a session that is marked,
//   not private, created by another person, or reached by the rules above;
// - a person other than its creator sent a turn into it, or into a session up
//   its chain: the prompt ledger (kortix.session_lifecycle_commands) holds a
//   `continue_session` row whose actor is that person. This finds a session
//   that was shared in the past, prompted by a colleague then, and is private
//   today. A past share that no colleague prompted left nothing to find: that
//   session stays unmarked. From this release on, every turn of another person
//   marks its session as it runs (markSessionReachedByTurn), so the ledger is
//   read here once.
//
// Only reached_by_others_at is written. updated_at is not (it is the session
// list's sort key). The UPDATE triggers on project_sessions fire on UPDATE OF
// status (project_sessions_project_audit) and BEFORE UPDATE OF metadata
// (refuse_moving_outside_data_boundary); this pass writes neither column, so
// neither fires. Row locks only; the house 5s lock budget keeps writers from
// queueing behind a batch.

export const shorthands = undefined;

const BATCH = 1000;
// A bound, not an expectation: 10 million sessions.
const MAX_BATCHES = 10000;
const STARTER_DEPTH = 32;
// A bound, not an expectation: each walk marks one more level of forks of forks.
const MAX_PASSES = STARTER_DEPTH + 1;
// The API's OUTSIDE_SENDER_SOURCES (drives/session-reach.ts).
const OUTSIDE_SENDER_SOURCES = `('email', 'telegram', 'discord', 'phone')`;

const STARTER_OF = (a) => `coalesce(${a}.parent_session_id, ${a}.metadata->>'spawned_by_session')`;

const reachedByOthers = (s) => `exists (
  with recursive chain(session_id, starter, visibility, group_id, marked, depth) as (
    select ${s}.session_id, ${STARTER_OF(s)}, ${s}.visibility::text, ${s}.group_id, ${s}.reached_by_others_at is not null, 0
    union all
    select p.session_id, ${STARTER_OF('p')}, p.visibility::text, p.group_id, p.reached_by_others_at is not null, c.depth + 1
      from chain c
      join kortix.project_sessions p on p.project_id = ${s}.project_id and p.session_id = c.starter
     where c.depth < ${STARTER_DEPTH})
  select 1 from chain c
   where c.marked
      or (c.depth > 0 and c.visibility <> 'private')
      or (c.depth = ${STARTER_DEPTH} and c.starter is not null)
      or exists (select 1 from kortix.session_lifecycle_commands l
                  where l.session_id = c.session_id
                    and l.command_type = 'continue_session'
                    and l.actor_user_id is not null
                    and l.actor_user_id is distinct from ${s}.created_by)
      or exists (select 1 from kortix.project_session_groups g
                  where g.project_id = ${s}.project_id
                    and g.group_id = c.group_id
                    and (g.visibility = 'project'
                         or g.created_by is distinct from ${s}.created_by
                         or exists (select 1 from kortix.project_session_group_members m
                                     where m.group_id = g.group_id and m.user_id is distinct from ${s}.created_by))))`;

/** The API's create rule for session `s`, all of it (`markSessionReachedAtCreate`). */
const REACHED_AT_CREATE = (s) => `(${s}.visibility <> 'private'
  or ${reachedByOthers(s)}
  or ${s}.metadata->>'source' in ${OUTSIDE_SENDER_SOURCES}
  or exists (select 1 from kortix.project_sessions f
              where f.project_id = ${s}.project_id
                and f.session_id::text = ${s}.metadata->>'forkedFromSessionId'
                and (f.reached_by_others_at is not null
                     or f.visibility <> 'private'
                     or f.created_by is distinct from ${s}.created_by
                     or ${reachedByOthers('f')})))`;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = async (pgm) => {
  pgm.noTransaction();
  // pgm.db.query, not pgm.sql: pgm.sql() is queued until up() returns, so a
  // timeout set through it would not govern the passes below.
  await pgm.db.query(`set lock_timeout = '5s'`);
  await pgm.db.query(`set statement_timeout = '5min'`);

  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    if ((await walk(pgm)) === 0) return;
  }
  throw new Error('session_reached_by_others_backfill: pass bound reached');
};

/** One walk over every row; answers how many rows it marked. */
async function walk(pgm) {
  let after = '';
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const { rows } = await pgm.db.query(
      `
      with win as (
        select session_id from kortix.project_sessions
         where session_id > $1
         order by session_id
         limit ${BATCH}
      ), marked as (
        update kortix.project_sessions s
           set reached_by_others_at = now()
         where s.session_id in (select session_id from win)
           and s.reached_by_others_at is null
           and ${REACHED_AT_CREATE('s')}
        returning 1
      )
      select (select max(session_id) from win) as last, (select count(*) from marked) as marked
      `,
      [after],
    );
    total += Number(rows[0]?.marked ?? 0);
    const last = rows[0]?.last;
    if (last == null) return total;
    after = last;
  }
  throw new Error('session_reached_by_others_backfill: batch bound reached');
}

export const down = false;
