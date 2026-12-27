/**
 * Integration test (real Postgres): the batched data pass
 * packages/db/migrations/20261207185234001_session_reached_by_others_backfill.concurrent.ts
 * marks every session that a person other than its creator can reach today
 * (`reached_by_others_at`), and nothing else, by the API's create rule: a
 * shared session, one its starter chain or Space reaches, one outside senders
 * prompt, and a fork of a session that is marked, shared, another person's or
 * reached. It walks the table in session_id order, 1,000 rows per statement,
 * and walks again until a walk marks nothing (a fork of a fork is markable only
 * once its source is marked); a second run changes nothing in one walk.
 *
 * The file's database ran the migration when it was made, on an empty table.
 * Each test writes rows with no mark and runs the pass's `up` again through a
 * node-pg-migrate stand-in that sends each statement to this database.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type SQL, eq, sql } from 'drizzle-orm';

const { projectSessionGroups, projectSessions, sessionLifecycleCommands } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { cleanupFixtures } = await import('./helpers/config-import');
const { installFollowSuite, person, startSession, world } = await import('./helpers/project-folder-follow');

installFollowSuite('session-reached-backfill');
afterAll(cleanupFixtures);

const MIGRATION = join(import.meta.dir, '../../../../packages/db/migrations/20261207185234001_session_reached_by_others_backfill.concurrent.ts');

type Pgm = { noTransaction: () => void; db: { query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }> } };

/** Runs the pass's `up` against this database; answers the statements it sent. */
async function runBackfill(): Promise<string[]> {
  const { up } = (await import(MIGRATION)) as { up: (pgm: Pgm) => Promise<void> };
  const sent: string[] = [];
  let noTransaction = false;
  await up({
    noTransaction: () => {
      noTransaction = true;
    },
    db: {
      query: async (text, values = []) => {
        sent.push(text.trim().split('\n')[0]!.trim());
        // `$n` placeholders become bound parameters.
        const chunks: SQL[] = text.split(/\$(\d+)/).map((part, i) => (i % 2 ? sql`${values[Number(part) - 1]}` : sql.raw(part)));
        const rows = (await db.execute(sql.join(chunks, sql``))) as unknown as Record<string, unknown>[];
        return { rows, rowCount: rows.length };
      },
    },
  });
  expect(noTransaction).toBe(true);
  return sent;
}

async function markOf(sessionId: string): Promise<Date | null> {
  const [row] = await db.select({ at: projectSessions.reachedByOthersAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  return row?.at ?? null;
}

describe('session_reached_by_others_backfill', () => {
  test('marks the reachable rows with no mark, leaves a private never-reached row and an earlier mark alone, and a second run changes nothing', async () => {
    const w = await world('reached-backfill');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const shared = (await startSession(w, launcher)).sessionId;
    const startedByShared = (await startSession(w, launcher)).sessionId;
    const inSpace = (await startSession(w, launcher)).sessionId;
    const own = (await startSession(w, launcher)).sessionId;
    const earlier = (await startSession(w, launcher)).sessionId;
    const [space] = await db
      .insert(projectSessionGroups)
      .values({ accountId: w.accountId, projectId: w.projectId, name: 'space-backfill', position: 0, visibility: 'project', createdBy: launcher.userId })
      .returning({ groupId: projectSessionGroups.groupId });
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, shared));
    await db.update(projectSessions).set({ parentSessionId: shared }).where(eq(projectSessions.sessionId, startedByShared));
    await db.update(projectSessions).set({ groupId: space!.groupId }).where(eq(projectSessions.sessionId, inSpace));
    const firstMark = new Date('2026-01-02T03:04:05.000Z');
    await db.update(projectSessions).set({ reachedByOthersAt: firstMark }).where(eq(projectSessions.sessionId, earlier));
    // 2,100 shared rows more: the walk takes three statements of 1,000 rows and one past the end.
    await db.execute(sql`
      insert into kortix.project_sessions (session_id, account_id, project_id, branch_name, created_by, visibility, origin, agent_name, metadata)
      select 'bulk-' || lpad(i::text, 5, '0'), ${w.accountId}::uuid, ${w.projectId}::uuid, 'session/bulk-' || i, ${launcher.userId}::uuid, 'project', 'user', 'helper', '{}'::jsonb
        from generate_series(1, 2100) i`);

    const sent = await runBackfill();
    // Two walks of four statements: the first marks rows, the second marks nothing.
    expect(sent.filter((s) => s.startsWith('with win as')).length).toBe(8);
    for (const id of [shared, startedByShared, inSpace]) expect(await markOf(id)).toBeInstanceOf(Date);
    expect(await markOf(own)).toBeNull();
    expect(await markOf(earlier)).toEqual(firstMark);
    const [bulk] = (await db.execute(sql`
      select count(*)::int as "all", count(reached_by_others_at)::int as marked
        from kortix.project_sessions where session_id like 'bulk-%'`)) as unknown as Array<{ all: number; marked: number }>;
    expect(bulk).toEqual({ all: 2100, marked: 2100 });

    const marks = async () =>
      (await db.execute(sql`select session_id, reached_by_others_at::text as at from kortix.project_sessions where project_id = ${w.projectId}::uuid order by session_id`)) as unknown as unknown[];
    const before = await marks();
    const again = await runBackfill();
    expect(again.filter((s) => s.startsWith('with win as')).length).toBe(4);
    expect(await marks()).toEqual(before);
  });

  test("marks forks by the create path's rule, a fork of a fork on the next walk, and sessions outside senders prompt; a fork of one's own private session stays unmarked", async () => {
    const w = await world('reached-backfill-forks');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const other = await person(w, 'other', { projectRole: 'manager' });
    const othersPrivate = (await startSession(w, other)).sessionId;
    const ownShared = (await startSession(w, launcher)).sessionId;
    const ownPrivate = (await startSession(w, launcher)).sessionId;
    // The walk goes in session_id order: the fork of a fork sorts before its source, so the walk that marks the
    // source has passed it already, and only the next walk marks it.
    const [forkOfFork, forkOfOthers] = [(await startSession(w, launcher)).sessionId, (await startSession(w, launcher)).sessionId].sort();
    const forkOfShared = (await startSession(w, launcher)).sessionId;
    const forkOfOwn = (await startSession(w, launcher)).sessionId;
    const fromEmail = (await startSession(w, launcher)).sessionId;
    await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, ownShared));
    const forkOf = (source: string) => sql`coalesce(metadata, '{}'::jsonb) || jsonb_build_object('forkedFromSessionId', ${source}::text)`;
    await db.update(projectSessions).set({ metadata: forkOf(othersPrivate) }).where(eq(projectSessions.sessionId, forkOfOthers));
    await db.update(projectSessions).set({ metadata: forkOf(ownShared) }).where(eq(projectSessions.sessionId, forkOfShared));
    await db.update(projectSessions).set({ metadata: forkOf(ownPrivate) }).where(eq(projectSessions.sessionId, forkOfOwn));
    // The launcher's fork of their own fork: markable only once forkOfOthers is marked, which one statement cannot see.
    await db.update(projectSessions).set({ metadata: forkOf(forkOfOthers) }).where(eq(projectSessions.sessionId, forkOfFork));
    await db.update(projectSessions).set({ metadata: sql`coalesce(metadata, '{}'::jsonb) || '{"source":"email"}'::jsonb` }).where(eq(projectSessions.sessionId, fromEmail));

    // One walk takes a statement per 1,000 rows of the table (this file's rows included) and one past the end.
    const [{ rows }] = (await db.execute(sql`select count(*)::int as rows from kortix.project_sessions`)) as unknown as Array<{ rows: number }>;
    const perWalk = Math.ceil(rows / 1000) + 1;
    const sent = await runBackfill();
    // Three walks: the forks, then the fork of a fork, then nothing.
    expect(sent.filter((s) => s.startsWith('with win as')).length).toBe(3 * perWalk);
    for (const id of [ownShared, forkOfOthers, forkOfShared, forkOfFork, fromEmail]) expect(await markOf(id)).toBeInstanceOf(Date);
    for (const id of [othersPrivate, ownPrivate, forkOfOwn]) expect(await markOf(id)).toBeNull();
  });

  test('marks a private session that another person prompted, and one it started, from the prompt ledger; prompts of its creator or of no person mark nothing', async () => {
    const w = await world('reached-backfill-ledger');
    const launcher = await person(w, 'launcher', { projectRole: 'manager' });
    const colleague = await person(w, 'colleague', { projectRole: 'manager' });
    const prompted = (await startSession(w, launcher)).sessionId;
    const started = (await startSession(w, launcher)).sessionId;
    const ownOnly = (await startSession(w, launcher)).sessionId;
    await db.update(projectSessions).set({ parentSessionId: prompted }).where(eq(projectSessions.sessionId, started));
    const turn = (sessionId: string, actorUserId: string | null, commandType = 'continue_session') =>
      db.insert(sessionLifecycleCommands).values({ commandType, source: 'ui', projectId: w.projectId, accountId: w.accountId, sessionId, actorUserId });
    // Shared once, prompted by the colleague then, private today.
    await turn(prompted, colleague.userId);
    await turn(prompted, launcher.userId);
    // Its creator's turns, a turn of no person (a trigger fire), and another command of the colleague.
    await turn(ownOnly, launcher.userId);
    await turn(ownOnly, null);
    await turn(ownOnly, colleague.userId, 'stop_session');
    await runBackfill();
    expect(await markOf(prompted)).toBeInstanceOf(Date);
    expect(await markOf(started)).toBeInstanceOf(Date);
    expect(await markOf(ownOnly)).toBeNull();
  });
});
