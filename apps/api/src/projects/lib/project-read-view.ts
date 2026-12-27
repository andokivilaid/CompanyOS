/**
 * Which rows of a project's work this caller reads: the full project, or
 * only their own work and the sessions they may open.
 *
 * A caller who holds `project.members.manage` on a human credential (a manager,
 * an owner, an account admin) reads every row. Everyone else — a plain
 * `member`, or any session-bound agent credential — reads a row only when they
 * created it or when its session is one they may open ("Who can open a
 * session": `loadVisibleSession`). Change requests, the review inbox, gateway
 * logs, gateway spend and git refs of sessions all ask this one question.
 *
 * A session-bound credential (`callerKortixSessionId`: a sandbox token, a
 * session-bound PAT) reads a row that names a session only through that
 * session: "I created it" counts only for a row with no session. Its person
 * created every row of its sibling sessions, and the session rules refuse
 * those siblings to it (another end user's backend session, a private channel
 * its thread is not in).
 *
 * Neither view reads a session of a private channel the caller is not in
 * (`hiddenSpaceIds`): a manager outside the channel does not read its threads'
 * work. Spend totals that name no session keep every row.
 */
import type { Context } from 'hono';
import { projectSessions } from '@kortix/db';
import { type AnyColumn, type SQL, and, eq, exists, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { isAgentPrincipalActor } from '../../iam/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '../../shared/db';
import { qualifiedColumn } from '../../shared/sql-qualified-column';
import { UUID_IN_TEXT_PATTERN, uuidsIn } from '../../shared/validate';
import { loadProjectForUser, projectCapabilityAllowed } from './http-project-access';
import { sessionListViewerSql } from './session-list';
import { loadVisibleSession, spawnAncestorChain, viewerManagerStanding } from './session-visibility';
import { hiddenSpaceIds, spaceVisibleFor } from '../../shared/space-access';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

export interface ProjectReadView {
  /** True: the caller reads every row of the project. */
  full: boolean;
  /**
   * SQL twin of `allows`: rows whose session the caller may open, or that the
   * caller created (a session-bound caller: created and naming no session).
   * Undefined in the full view (no filter).
   */
  where(sessionColumn: AnyColumn | SQL, createdByColumn?: AnyColumn): SQL | undefined;
  /** May the caller read a row with this session and creator? */
  allows(row: { sessionId?: string | null; createdBy?: string | null }): Promise<boolean>;
  /**
   * May the caller read these git refs? A session branch is named by its
   * session id, so a ref that contains a UUID the caller may not open as a
   * session (`<id>`, `origin/<id>`, `<id>~2`) is refused. A session-bound
   * credential also reads the branches of its spawn ancestors outside hidden
   * channels (`spawnAncestorIds`): a worker opens change requests into its
   * coordinator's branch.
   */
  refsVisible(...refs: Array<string | null | undefined>): Promise<boolean>;
  /**
   * SQL twin of `refsVisible`: rows whose ref columns name no session the
   * caller may not open. Undefined when every ref is visible (no filter).
   */
  refsWhere(...refColumns: AnyColumn[]): SQL | undefined;
  /** Of these session ids, the ones the caller may read the work of. */
  visibleSessionIds(ids: readonly string[]): Promise<Set<string>>;
  /**
   * Of these session ids, the ones the caller may open as a session. The full
   * view reads every session's work, but a manager may still not open another
   * person's private session, and the session list hides its title.
   */
  openableSessionIds(ids: readonly string[]): Promise<Set<string>>;
}

/**
 * Manager standing for project-wide reads. A session-bound credential never
 * carries it (`viewerManagerStanding`).
 */
export async function callerManagesProject(c: Context, loaded: LoadedProject): Promise<boolean> {
  return viewerManagerStanding(callerKortixSessionId(c), () =>
    projectCapabilityAllowed(
      c,
      loaded.userId,
      loaded.row.accountId,
      loaded.row.projectId,
      PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE,
    ),
  );
}

/**
 * The SQL `uuidsIn` of these ref columns: one row per UUID-shaped substring,
 * as `ref_uuid.m[1]`, matched with its case, as `refsVisible` matches it.
 * The columns are the outer row's, always qualified (`qualifiedColumn`).
 */
function refUuidsSql(refColumns: AnyColumn[]): SQL {
  const text = sql.join(
    refColumns.map((column) => sql`coalesce(${qualifiedColumn(column as PgColumn)}, '')`),
    sql` || ' ' || `,
  );
  return sql`regexp_matches(${text}, ${UUID_IN_TEXT_PATTERN}, 'gi') as ref_uuid(m)`;
}

/** The session named by the current `refUuidsSql` row, among `sessions`. */
const refSessionIn = (sessions: SQL | undefined) =>
  db
    .select({ one: sql`1` })
    .from(projectSessions)
    .where(and(sql`${projectSessions.sessionId} = ref_uuid.m[1]`, sessions));

/**
 * A branch name no repository holds. A git read of a ref the caller may not
 * open (`readableReadRef`, routes/project-files.ts) reads this one instead, so
 * the caller gets exactly the answer for a ref that does not exist.
 */
export const NO_SUCH_REF = 'kortix-no-such-ref';

/**
 * The sessions whose branches a session-bound credential of `sessionId` opens
 * for its ref checks: the sessions up its spawn chain, as `isSpawnAncestor`
 * reads them (`metadata.spawned_by_session`, which only a box creating its own
 * child sets; a person-set `parent_session_id` is not followed), each outside
 * a private channel the caller is not in (`hidden`). The channel is read live.
 */
export async function spawnAncestorIds(projectId: string, sessionId: string, hidden: ReadonlySet<string>): Promise<Set<string>> {
  const chain = await spawnAncestorChain(projectId, sessionId);
  if (chain.length === 0) return new Set();
  const rows = await db
    .select({ sessionId: projectSessions.sessionId, spaceId: projectSessions.spaceId })
    .from(projectSessions)
    .where(and(eq(projectSessions.projectId, projectId), inArray(projectSessions.sessionId, chain)));
  return new Set(rows.filter((row) => spaceVisibleFor(hidden, row.spaceId)).map((row) => row.sessionId));
}

export async function projectReadView(c: Context, loaded: LoadedProject): Promise<ProjectReadView> {
  const bound = callerKortixSessionId(c);
  const hidden = [...(await hiddenSpaceIds(loaded.row.projectId, loaded.userId, bound))];
  // The sessions this caller may open, by the session list's SQL rules
  // (`sessionListViewerSql`, the twin of `isProjectSessionVisibleTo`).
  // Deleted sessions stay in: their work is still the caller's.
  const visibleSql = and(
    eq(projectSessions.projectId, loaded.row.projectId),
    eq(projectSessions.accountId, loaded.row.accountId),
    sessionListViewerSql({
      scope: 'project',
      allowDeleted: true,
      viewerId: loaded.userId,
      boundCredentialSessionId: bound,
      agentPrincipal: loaded.actor ? isAgentPrincipalActor(loaded.actor) : false,
      canManageProject: false,
      accountSessionOversight: false,
      hiddenSpaceIds: new Set(hidden),
    }),
  );
  const visibleSessionIdsSql = db
    .select({ sessionId: projectSessions.sessionId })
    .from(projectSessions)
    .where(visibleSql);
  const visibleSessionIds = async (ids: readonly string[]): Promise<Set<string>> => {
    const out = new Set<string>();
    // A busy repository carries thousands of session branches: stay far below
    // the 65,535 bind-parameter limit per statement.
    for (let i = 0; i < ids.length; i += 5_000) {
      const rows = await db
        .select({ sessionId: projectSessions.sessionId })
        .from(projectSessions)
        .where(
          and(
            inArray(projectSessions.sessionId, ids.slice(i, i + 5_000)),
            inArray(projectSessions.sessionId, visibleSessionIdsSql),
          ),
        );
      for (const row of rows) out.add(row.sessionId);
    }
    return out;
  };
  if (await callerManagesProject(c, loaded)) {
    if (hidden.length === 0) {
      return {
        full: true,
        where: () => undefined,
        allows: async () => true,
        refsVisible: async () => true,
        refsWhere: () => undefined,
        visibleSessionIds: async (ids) => new Set(ids),
        openableSessionIds: visibleSessionIds,
      };
    }
    // Every row but those of a hidden private channel's sessions.
    const inHiddenSpace = and(eq(projectSessions.projectId, loaded.row.projectId), inArray(projectSessions.spaceId, hidden));
    const hiddenAmong = async (ids: readonly string[]): Promise<Set<string>> => {
      const out = new Set<string>();
      for (let i = 0; i < ids.length; i += 5_000) {
        const rows = await db
          .select({ sessionId: projectSessions.sessionId })
          .from(projectSessions)
          .where(and(inArray(projectSessions.sessionId, ids.slice(i, i + 5_000)), inHiddenSpace));
        for (const row of rows) out.add(row.sessionId);
      }
      return out;
    };
    const fullVisible = async (ids: readonly string[]): Promise<Set<string>> => {
      const out = await hiddenAmong(ids);
      return new Set(ids.filter((id) => !out.has(id)));
    };
    return {
      full: true,
      where: (sessionColumn) => {
        if (sessionColumn === projectSessions.sessionId) {
          throw new Error('projectReadView.where needs the outer table\'s session column, not project_sessions.session_id');
        }
        return notExists(
          db
            .select({ one: sql`1` })
            .from(projectSessions)
            .where(and(eq(projectSessions.sessionId, sessionColumn), inHiddenSpace)),
        );
      },
      allows: async (row) => !row.sessionId || (await fullVisible([row.sessionId])).has(row.sessionId),
      refsVisible: async (...refs) => {
        const ids = refs.flatMap((ref) => (ref ? uuidsIn(ref) : []));
        return ids.length === 0 || (await hiddenAmong(ids)).size === 0;
      },
      refsWhere: (...refColumns) =>
        sql`not exists (select 1 from ${refUuidsSql(refColumns)} where ${exists(refSessionIn(inHiddenSpace))})`,
      visibleSessionIds: fullVisible,
      openableSessionIds: visibleSessionIds,
    };
  }
  // A session-bound credential also opens its spawn ancestors' branches, for the ref checks only.
  const ancestors = bound === null ? new Set<string>() : await spawnAncestorIds(loaded.row.projectId, bound, new Set(hidden));
  const ancestorList = [...ancestors];
  return {
    full: false,
    visibleSessionIds,
    openableSessionIds: visibleSessionIds,
    refsVisible: async (...refs) => {
      const ids = refs.flatMap((ref) => (ref ? uuidsIn(ref) : [])).filter((id) => !ancestors.has(id));
      if (ids.length === 0) return true;
      const visible = await visibleSessionIds(ids);
      return ids.every((id) => visible.has(id));
    },
    refsWhere: (...refColumns) => {
      const notAncestor = ancestorList.length === 0
        ? undefined
        : sql`ref_uuid.m[1] not in (${sql.join(ancestorList.map((id) => sql`${id}`), sql`, `)})`;
      return sql`not exists (select 1 from ${refUuidsSql(refColumns)} where ${and(notAncestor, notExists(refSessionIn(visibleSql)))})`;
    },
    // A correlated EXISTS, not `IN (visible ids)`: under the OR the IN form is
    // always a hashed subplan that reads (and detoasts the metadata of) every
    // session of the project, ~600 ms on a 15k-session project for 4 pending
    // calls. EXISTS lets the planner probe the session by primary key per row,
    // and it still picks the hashed form when the outer side is large.
    // The inner query reads `project_sessions` unaliased: passed its own
    // `session_id`, the EXISTS would compare the column to itself and admit
    // every row. Refuse that instead of leaking.
    where: (sessionColumn, createdByColumn) => {
      if (sessionColumn === projectSessions.sessionId) {
        throw new Error('projectReadView.where needs the outer table\'s session column, not project_sessions.session_id');
      }
      // A session-bound caller's own rows count only when they name no session.
      const mine = createdByColumn ? eq(createdByColumn, loaded.userId) : undefined;
      return or(
        exists(
          db
            .select({ one: sql`1` })
            .from(projectSessions)
            .where(and(eq(projectSessions.sessionId, sessionColumn), visibleSql)),
        ),
        mine && bound !== null ? and(isNull(sessionColumn), mine) : mine,
      );
    },
    allows: async (row) => {
      const mine = Boolean(row.createdBy) && row.createdBy === loaded.userId;
      if (!row.sessionId) return mine;
      // A session-bound caller reads a session's row only through the session.
      if (mine && bound === null) return true;
      return (await loadVisibleSession(loaded, row.sessionId, c.get('sessionId') ?? null, bound)) !== null;
    },
  };
}
