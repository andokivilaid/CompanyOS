/**
 * Needs you: one read per store, each with that store's own rule for who may
 * decide an item. Nothing here decides access on its own terms:
 *
 * - Session asks: `listOpenAsks` (the GET /asks service), then the GET /asks
 *   filter: not in a private channel the caller is outside of, a session the
 *   caller may open (`visibleAskSessionIds`), and `mayDecideAsk`. A connector
 *   approval takes the resolve route's rule on its own session (`askListable`).
 * - Review: `openReviewSummaries` with the `needs_you` segment (the GET /review/items
 *   service), which applies `projectReadView`, `changeRequestRowsVisible` and
 *   the per-call verdict. Native items and change requests also need
 *   `project.review.act`, the right the act route asks for.
 * - Requests to join the workspace: whoever holds `project.members.manage`.
 * - Goals: the creator answers a goal (`answerGoal`), and only while it is not
 *   paused and its owner session is not lost.
 *
 * The resolved reads keep the same rules over the rows decided since the start
 * of the caller's day. Each returns at most `RESOLVED_READ_LIMIT` rows per
 * table before the visibility filter.
 */
import {
  changeRequests,
  connectorCalls,
  projectGoalEvents,
  projectGoals,
  projectSessions,
  reviewItems,
  sessionColleagueAccess,
  sessionPendingPermissions,
  sessionPendingQuestions,
} from '@kortix/db';
import { and, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import type { Actor } from '../../../iam/actor';
import { db } from '../../../shared/db';
import { hiddenSpaceIds } from '../../../shared/space-access';
import { qualifiedColumn } from '../../../shared/sql-qualified-column';
import { changeRequestRowsVisible } from '../../change-requests';
import { callRisk, changeRequestToReviewItem } from '../../review-adapters';
import { openReviewSummaries, reviewRowsVisible, serializeReviewItem, statusesForSegment } from '../../review-items';
import { listPendingJoinRequests } from '../access-requests';
import { type ApprovalCaller, approvalTargetOf, mayResolveApproval } from '../approval-authority';
import { type AskVisibilityCaller, visibleAskSessionIds } from '../ask-visibility';
import { describeColleagueAccess } from '../colleague-access';
import type { ProjectReadView } from '../project-read-view';
import { mayDecideAsk } from '../question-answer';
import { readAskSessions } from '../session-ask-sessions';
import { type SessionAsk, listOpenAsks, permissionTitle, surfaceSessionIds } from '../session-asks';
import { grantRequestNames, listOpenGrantRequests } from '../grant-requests';
import { type AskSessionPair, askListable, inboxItem, joinRequestItem, openAskItem, patternsText, questionHeadline, sessionlessGrantItem } from './items';
import { NEEDS_YOU_HREF, NEEDS_YOU_ID, type SourceItem, approvalTitle, isoOf, itemDetail, itemTitle } from './map';

/** Rows read per table for `resolved_today`, before the caller's filter. */
const RESOLVED_READ_LIMIT = 200;

/** Open asks read before the caller's filter: the GET /asks ceiling. */
const OPEN_ASKS_READ_LIMIT = 500;

/** Sessions with an open ask the second read takes (`readOpenAsks`): the newest the caller may decide. */
const OPEN_ASK_SESSIONS_LIMIT = 2_000;

/** Sessions with an open ask read per page before the caller's filter, and the most pages read. */
const OPEN_ASK_SESSIONS_PAGE = 2_000;
const OPEN_ASK_SESSIONS_PAGES = 5;

type VisibleSessionRequest = Parameters<typeof visibleAskSessionIds>[0];

/** Who calls, as plain values the route read from the request. */
export interface NeedsYouCaller {
  projectId: string;
  userId: string;
  /** The project and principal the session visibility reads take. */
  loaded: VisibleSessionRequest;
  visibility: AskVisibilityCaller;
  /** The session a session-bound credential carries; null for a person's own credential. */
  boundSessionId: string | null;
  /** The approval caller (`approvalCallerOf`); memoized by the route. */
  approvalCaller: () => Promise<ApprovalCaller>;
  /** The caller's review read view; null without `project.review.read` (no review items). */
  reviewView: ProjectReadView | null;
  /** The caller holds `project.review.act`: may decide native review items and change requests. */
  reviewAct: boolean;
  /** The caller holds `project.members.manage`: may let a person join the workspace. Absent: may not. */
  mayManageMembers?: boolean;
  /** The person who may answer goals; null when goals are off or the caller is a session. */
  goalUserId: string | null;
  /** The request's actor, for the agent gate of the Bots; absent: the person's own JWT actor. */
  actor?: Actor;
  /** May the caller decide this access request (`grantDecisionCheck`)? Absent: a workspace manager may. */
  mayDecideGrant?: (row: { requesterType: string; resourceType: string; resourceId: string }) => Promise<boolean>;
}

// ── Session asks ─────────────────────────────────────────────────────────────

/** An ask row in the shape the GET /asks filter reads. */
type AskLike = AskSessionPair & { kind?: string };

/** The asks of `rows` the caller may see and decide: the GET /asks filter (`askListable`). */
async function decidableAsks<T extends AskLike>(caller: NeedsYouCaller, rows: readonly T[]): Promise<T[]> {
  if (rows.length === 0) return [];
  const ids = rows.flatMap((row) => [row.session_id, row.surface_session_id]);
  const approvalIds = rows.flatMap((row) => (row.kind === 'approval' ? [row.session_id] : []));
  // Who may decide an access request depends on none of the other reads: it is asked next to them, not after.
  const [approval, sessions, hidden, openable, reviewVisible, grantable] = await Promise.all([
    caller.approvalCaller(),
    readAskSessions(caller.projectId, ids),
    hiddenSpaceIds(caller.projectId, caller.userId, caller.boundSessionId),
    visibleAskSessionIds(caller.loaded, ids, caller.visibility),
    caller.reviewView && approvalIds.length > 0 ? caller.reviewView.visibleSessionIds(approvalIds) : new Set<string>(),
    grantDecisions(caller, rows),
  ]);
  return rows.filter((row, index) => {
    const surfaceRow = sessions.get(row.surface_session_id) ?? sessions.get(row.session_id);
    if (surfaceRow?.spaceId && hidden.has(surfaceRow.spaceId)) return false;
    return askListable(row, { openable, reviewVisible, mayDecide: (pair) => mayDecideAsk(approval, sessions, pair), mayGrant: grantable[index] });
  });
}

/** Per row: may the caller decide it, if it is an access request (the rule of `grantDecisionCheck`). */
async function grantDecisions(caller: NeedsYouCaller, rows: readonly AskLike[]): Promise<boolean[]> {
  return Promise.all(
    rows.map(async (row) => {
      const grant = (row as { grant?: { requester_type: string; resource_type: string; resource_id: string } }).grant;
      if (row.kind !== 'grant' || !grant) return false;
      if (!caller.mayDecideGrant) return (await caller.approvalCaller()).isManager;
      return caller.mayDecideGrant({ requesterType: grant.requester_type, resourceType: grant.resource_type, resourceId: grant.resource_id });
    }),
  );
}

/**
 * One page of the sessions with an open ask, as (session, surface, kind)
 * rows, newest ask first. `kind` is `approval` for a connector call, so the
 * filter takes the same rule as the ask read that follows (`askListable`);
 * other asks share one rule and carry no kind. A connector call stores only
 * its session: its surface is resolved the way `listOpenAsks` resolves it,
 * for the whole page in one read. Expiry is not checked here; the ask read
 * that follows checks it.
 */
export async function openAskSessionsPage(projectId: string, offset: number): Promise<AskLike[]> {
  const rows = await db.execute<{ session_id: string; surface_session_id: string | null; kind: string | null }>(sql`
    with open_asks as (
      select ${sessionPendingQuestions.sessionId} as session_id, ${sessionPendingQuestions.surfaceSessionId} as surface_session_id, null::text as kind, ${sessionPendingQuestions.askedAt} as at
        from ${sessionPendingQuestions}
       where ${sessionPendingQuestions.projectId} = ${projectId} and ${sessionPendingQuestions.answeredAt} is null
      union all
      select ${sessionPendingPermissions.sessionId}, ${sessionPendingPermissions.surfaceSessionId}, null, ${sessionPendingPermissions.askedAt}
        from ${sessionPendingPermissions}
       where ${sessionPendingPermissions.projectId} = ${projectId} and ${sessionPendingPermissions.decidedAt} is null
      union all
      select ${sessionColleagueAccess.sessionId}, ${sessionColleagueAccess.surfaceSessionId}, null, ${sessionColleagueAccess.askedAt}
        from ${sessionColleagueAccess}
       where ${sessionColleagueAccess.projectId} = ${projectId} and ${sessionColleagueAccess.decidedAt} is null
      union all
      select ${connectorCalls.sessionId}::text, null, 'approval', ${connectorCalls.createdAt}
        from ${connectorCalls}
       where ${connectorCalls.projectId} = ${projectId} and ${connectorCalls.status} = 'pending_approval' and ${connectorCalls.sessionId} is not null
    )
    select session_id, surface_session_id, kind
      from open_asks
     group by session_id, surface_session_id, kind
     order by max(at) desc, session_id, surface_session_id, kind nulls first
     limit ${OPEN_ASK_SESSIONS_PAGE} offset ${offset}
  `);
  const list = [...rows];
  const surfaces = await surfaceSessionIds(list.filter((row) => row.surface_session_id === null).map((row) => row.session_id));
  return list.map((row) => ({
    session_id: row.session_id,
    surface_session_id: row.surface_session_id ?? surfaces.get(row.session_id) ?? row.session_id,
    ...(row.kind ? { kind: row.kind } : {}),
  }));
}

/**
 * The sessions with an open ask the caller may decide, newest ask first, at
 * most {@link OPEN_ASK_SESSIONS_LIMIT}. Each page is filtered before the cap,
 * so sessions the caller may not decide never crowd out ones the caller may.
 */
async function decidableAskSessions(caller: NeedsYouCaller): Promise<AskLike[]> {
  const out: AskLike[] = [];
  for (let page = 0; page < OPEN_ASK_SESSIONS_PAGES && out.length < OPEN_ASK_SESSIONS_LIMIT; page++) {
    const rows = await openAskSessionsPage(caller.projectId, page * OPEN_ASK_SESSIONS_PAGE);
    out.push(...(await decidableAsks(caller, rows)));
    if (rows.length < OPEN_ASK_SESSIONS_PAGE) break;
  }
  return out.slice(0, OPEN_ASK_SESSIONS_LIMIT);
}

/**
 * Open asks the caller may decide. The first read takes the newest asks of the
 * project. When it is full, asks the caller may not decide can fill it and
 * hide older ones the caller may decide, so a second read takes the newest
 * asks of only the sessions the caller may decide in. Who may decide an ask
 * depends only on its session, its surface and whether it is a connector
 * approval (`decidableAsks`), so both reads take one rule.
 */
export async function readOpenAsks(caller: NeedsYouCaller): Promise<SourceItem[]> {
  const toItem = (ask: SessionAsk) => openAskItem(ask, caller.reviewView !== null);
  const read = (asks: readonly SessionAsk[]) => decidableAsks(caller, asks);
  const projectMetadata = caller.loaded.row.metadata;
  const first = await listOpenAsks({ projectId: caller.projectId, limit: OPEN_ASKS_READ_LIMIT, projectMetadata });
  const decided = await read(first);
  if (first.length < OPEN_ASKS_READ_LIMIT) return decided.map(toItem);
  const sessions = await decidableAskSessions(caller);
  const sessionIds = [...new Set(sessions.map((row) => row.session_id))];
  if (sessionIds.length === 0) return decided.map(toItem);
  const second = await read(await listOpenAsks({ projectId: caller.projectId, sessionIds, limit: OPEN_ASKS_READ_LIMIT, projectMetadata }));
  const seen = new Set(decided.map((ask) => ask.id));
  return [...decided, ...second.filter((ask) => !seen.has(ask.id))].map(toItem);
}

/**
 * Access requests made outside a session (`kortix access ask`, the SDK, a
 * refusal's "Request access"): no session carries them, so they are listed
 * here for whoever may decide them, and open in Review.
 */
export async function readOpenSessionlessGrants(caller: NeedsYouCaller): Promise<SourceItem[]> {
  if (caller.boundSessionId) return [];
  const rows = (await listOpenGrantRequests({ projectId: caller.projectId, limit: OPEN_ASKS_READ_LIMIT })).filter((row) => !row.sessionId);
  const may = await Promise.all(rows.map(async (row) => (caller.mayDecideGrant ? caller.mayDecideGrant(row) : (await caller.approvalCaller()).isManager)));
  const decidable = rows.filter((_, index) => may[index]);
  const names = await grantRequestNames(decidable);
  return decidable.map((row) => sessionlessGrantItem(row, names.get(row.id)));
}

/** People who ask to join the workspace, for whoever may let them in. A session never decides one here. */
export async function readOpenJoinRequests(caller: NeedsYouCaller): Promise<SourceItem[]> {
  if (caller.boundSessionId || !caller.mayManageMembers) return [];
  return (await listPendingJoinRequests(caller.projectId, OPEN_ASKS_READ_LIMIT)).map(joinRequestItem);
}

type ResolvedAsk = AskLike & { item: SourceItem };

/**
 * Asks decided since `since` that the caller could decide. A question counts
 * when a person answered or dismissed it: it carries answers, or it was a
 * parked ask (only a person or its expiry closes one, and expiry writes no
 * `answered_at`). A question the turn end closed is not a decision. A
 * permission or access ask counts with a person's decision, not `expired` or
 * `withdrawn`.
 */
export async function readResolvedAsks(caller: NeedsYouCaller, since: Date): Promise<SourceItem[]> {
  const sinceIso = since.toISOString();
  const [questions, permissions, access] = await Promise.all([
    db
      .select({
        id: sessionPendingQuestions.id,
        sessionId: sessionPendingQuestions.sessionId,
        surfaceSessionId: sessionPendingQuestions.surfaceSessionId,
        questions: sessionPendingQuestions.questions,
        askedAt: sessionPendingQuestions.askedAt,
        answeredAt: sessionPendingQuestions.answeredAt,
      })
      .from(sessionPendingQuestions)
      .where(
        and(
          eq(sessionPendingQuestions.projectId, caller.projectId),
          gte(sessionPendingQuestions.answeredAt, sinceIso),
          or(isNotNull(sessionPendingQuestions.answers), eq(sessionPendingQuestions.parkable, true)),
        ),
      )
      .orderBy(desc(sessionPendingQuestions.answeredAt))
      .limit(RESOLVED_READ_LIMIT),
    db
      .select({
        id: sessionPendingPermissions.id,
        sessionId: sessionPendingPermissions.sessionId,
        surfaceSessionId: sessionPendingPermissions.surfaceSessionId,
        tool: sessionPendingPermissions.tool,
        patterns: sessionPendingPermissions.patterns,
        askedAt: sessionPendingPermissions.askedAt,
        decidedAt: sessionPendingPermissions.decidedAt,
      })
      .from(sessionPendingPermissions)
      .where(
        and(
          eq(sessionPendingPermissions.projectId, caller.projectId),
          gte(sessionPendingPermissions.decidedAt, sinceIso),
          inArray(sessionPendingPermissions.decision, ['once', 'always', 'reject']),
        ),
      )
      .orderBy(desc(sessionPendingPermissions.decidedAt))
      .limit(RESOLVED_READ_LIMIT),
    db
      .select({
        id: sessionColleagueAccess.id,
        sessionId: sessionColleagueAccess.sessionId,
        surfaceSessionId: sessionColleagueAccess.surfaceSessionId,
        title: sessionColleagueAccess.title,
        connectors: sessionColleagueAccess.connectors,
        secrets: sessionColleagueAccess.secrets,
        askedAt: sessionColleagueAccess.askedAt,
        decidedAt: sessionColleagueAccess.decidedAt,
      })
      .from(sessionColleagueAccess)
      .where(
        and(
          eq(sessionColleagueAccess.projectId, caller.projectId),
          gte(sessionColleagueAccess.decidedAt, sinceIso),
          inArray(sessionColleagueAccess.decision, ['allow', 'deny']),
        ),
      )
      .orderBy(desc(sessionColleagueAccess.decidedAt))
      .limit(RESOLVED_READ_LIMIT),
  ]);
  const resolved = (sessionId: string, surface: string | null, item: Omit<SourceItem, 'session_id' | 'surface_session_id' | 'href'>): ResolvedAsk => {
    const surfaceSessionId = surface ?? sessionId;
    return { session_id: sessionId, surface_session_id: surfaceSessionId, item: { ...item, session_id: sessionId, surface_session_id: surfaceSessionId, href: NEEDS_YOU_HREF.session(surfaceSessionId), answer_session_id: surfaceSessionId } };
  };
  const rows: ResolvedAsk[] = [
    ...questions.map((q) =>
      resolved(q.sessionId, q.surfaceSessionId, {
        id: NEEDS_YOU_ID.ask('question', q.id),
        kind: 'question',
        title: itemTitle(questionHeadline(q.questions), 'The agent asked you a question'),
        detail: null,
        created_at: isoOf(q.askedAt),
        resolved_at: isoOf(q.answeredAt),
      }),
    ),
    ...permissions.map((p) =>
      resolved(p.sessionId, p.surfaceSessionId, {
        id: NEEDS_YOU_ID.ask('permission', p.id),
        kind: 'permission',
        title: itemTitle(permissionTitle(p.tool, p.patterns), `Run ${p.tool}`),
        detail: itemDetail(patternsText(p.patterns)),
        created_at: isoOf(p.askedAt),
        resolved_at: isoOf(p.decidedAt),
      }),
    ),
    ...access.map((a) => {
      const lists = { connectors: stringList(a.connectors), secrets: stringList(a.secrets) };
      return resolved(a.sessionId, a.surfaceSessionId, {
        id: NEEDS_YOU_ID.ask('access', a.id),
        kind: 'access',
        title: itemTitle(`A colleague for "${a.title}" needs ${describeColleagueAccess(lists)}`, 'A colleague needed access'),
        detail: null,
        created_at: isoOf(a.askedAt),
        resolved_at: isoOf(a.decidedAt),
      });
    }),
  ];
  return (await decidableAsks(caller, rows)).map((row) => row.item);
}

// ── Review ───────────────────────────────────────────────────────────────────

/** Open Review items the caller may decide: the `needs_you` segment of GET /review/items. */
export async function readOpenReview(caller: NeedsYouCaller): Promise<SourceItem[]> {
  if (!caller.reviewView) return [];
  const rows = await openReviewSummaries(caller.projectId, caller.approvalCaller, caller.reviewView, caller.reviewAct);
  return rows.map(row => inboxItem(row, false));
}

/**
 * Review items decided since `since` that the caller could decide: native
 * items acted on, change requests merged or closed, and connector calls a
 * person approved or denied that the caller may resolve (`mayResolveApproval`).
 */
export async function readResolvedReview(caller: NeedsYouCaller, since: Date): Promise<SourceItem[]> {
  const view = caller.reviewView;
  if (!view) return [];
  const [natives, crs, calls] = await Promise.all([
    caller.reviewAct
      ? db
          .select()
          .from(reviewItems)
          .where(
            and(
              eq(reviewItems.projectId, caller.projectId),
              inArray(reviewItems.status, statusesForSegment('done')),
              gte(reviewItems.actedAt, since),
              reviewRowsVisible(view),
            ),
          )
          .orderBy(desc(reviewItems.actedAt))
          .limit(RESOLVED_READ_LIMIT)
      : [],
    caller.reviewAct
      ? db
          .select()
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.projectId, caller.projectId),
              inArray(changeRequests.status, ['merged', 'closed']),
              sql`coalesce(${changeRequests.mergedAt}, ${changeRequests.closedAt}) >= ${since.toISOString()}::timestamptz`,
              changeRequestRowsVisible(view),
            ),
          )
          .orderBy(desc(sql`coalesce(${changeRequests.mergedAt}, ${changeRequests.closedAt})`))
          .limit(RESOLVED_READ_LIMIT)
      : [],
    db
      .select({
        ...getTableColumns(connectorCalls),
        sessionCreatedBy: projectSessions.createdBy,
        sessionOrigin: projectSessions.origin,
      })
      .from(connectorCalls)
      .leftJoin(
        projectSessions,
        and(eq(projectSessions.sessionId, sql`${connectorCalls.sessionId}::text`), eq(projectSessions.projectId, connectorCalls.projectId)),
      )
      .where(
        and(
          eq(connectorCalls.projectId, caller.projectId),
          isNotNull(connectorCalls.approvedBy),
          inArray(connectorCalls.status, ['ok', 'denied', 'approved']),
          gte(connectorCalls.resolvedAt, since),
          view.where(sql`${connectorCalls.sessionId}::text`, connectorCalls.actingUserId),
        ),
      )
      .orderBy(desc(connectorCalls.resolvedAt))
      .limit(RESOLVED_READ_LIMIT),
  ]);
  const approval = calls.length > 0 ? await caller.approvalCaller() : null;
  const decidableCalls = calls.filter((call) => {
    if (!approval) return false;
    const target = approvalTargetOf(call, { createdBy: call.sessionCreatedBy ?? null, origin: call.sessionOrigin ?? null });
    return mayResolveApproval({ ...approval, targetSessionOrigin: target.origin, targetSessionCreatedBy: target.createdBy }).allowed;
  });
  return [
    ...natives.map((row) => inboxItem(serializeReviewItem(row), true)),
    ...crs.map((row) => inboxItem(changeRequestToReviewItem(row), true)),
    ...decidableCalls.map((call): SourceItem => ({
      id: NEEDS_YOU_ID.call(call.executionId),
      kind: 'approval',
      title: approvalTitle(call.actionPath),
      detail: null,
      risk: callRisk(call.risk),
      reviewer_id: null,
      session_id: call.sessionId ?? null,
      created_at: call.createdAt.toISOString(),
      resolved_at: call.resolvedAt?.toISOString() ?? null,
      href: NEEDS_YOU_HREF.review(NEEDS_YOU_ID.call(call.executionId)),
    })),
  ];
}

// ── Goals ────────────────────────────────────────────────────────────────────

/** Goals waiting on the caller that the caller may answer (`answerGoal`'s rules). */
export async function readOpenGoals(caller: NeedsYouCaller): Promise<SourceItem[]> {
  if (!caller.goalUserId) return [];
  const rows = await db
    .select({
      goalId: projectGoals.goalId,
      title: projectGoals.title,
      waitingOn: projectGoals.waitingOn,
      ownerSessionId: projectGoals.ownerSessionId,
      updatedAt: projectGoals.updatedAt,
      // When it started to wait: its newest move into waiting_on_user.
      waitingSince: sql<string | null>`(select max(e.at) from ${projectGoalEvents} e where e.goal_id = ${qualifiedColumn(projectGoals.goalId)} and e.to_state = 'waiting_on_user')`,
    })
    .from(projectGoals)
    .where(
      and(
        eq(projectGoals.projectId, caller.projectId),
        eq(projectGoals.state, 'waiting_on_user'),
        eq(projectGoals.createdByUserId, caller.goalUserId),
        isNull(projectGoals.pausedAt),
        or(isNull(projectGoals.blockedReason), ne(projectGoals.blockedReason, 'owner_lost')),
      ),
    )
    .orderBy(desc(projectGoals.updatedAt))
    .limit(OPEN_ASKS_READ_LIMIT);
  return rows.map((row) => ({
    id: NEEDS_YOU_ID.goal(row.goalId),
    kind: 'goal',
    title: itemTitle(row.title, 'A goal waits on you'),
    detail: itemDetail(row.waitingOn),
    session_id: row.ownerSessionId,
    created_at: row.waitingSince ? isoOf(row.waitingSince) : row.updatedAt.toISOString(),
    resolved_at: null,
    href: NEEDS_YOU_HREF.goal(row.goalId),
  }));
}

/** Goals the caller answered out of `waiting_on_user` since `since`: the goal's `answered` events. */
export async function readResolvedGoals(caller: NeedsYouCaller, since: Date): Promise<SourceItem[]> {
  if (!caller.goalUserId) return [];
  const rows = await db
    .select({
      goalId: projectGoals.goalId,
      title: projectGoals.title,
      ownerSessionId: projectGoals.ownerSessionId,
      message: projectGoalEvents.message,
      at: projectGoalEvents.at,
      waitingSince: sql<string | null>`(select max(w.at) from ${projectGoalEvents} w where w.goal_id = ${qualifiedColumn(projectGoals.goalId)} and w.to_state = 'waiting_on_user' and w.at <= ${qualifiedColumn(projectGoalEvents.at)})`,
    })
    .from(projectGoalEvents)
    .innerJoin(projectGoals, eq(projectGoals.goalId, projectGoalEvents.goalId))
    .where(
      and(
        eq(projectGoalEvents.projectId, caller.projectId),
        eq(projectGoalEvents.kind, 'answered'),
        eq(projectGoalEvents.fromState, 'waiting_on_user'),
        gte(projectGoalEvents.at, since),
        eq(projectGoals.createdByUserId, caller.goalUserId),
      ),
    )
    .orderBy(desc(projectGoalEvents.at))
    .limit(RESOLVED_READ_LIMIT);
  return rows.map((row) => ({
    id: NEEDS_YOU_ID.goal(row.goalId),
    kind: 'goal',
    title: itemTitle(row.title, 'A goal waited on you'),
    detail: itemDetail(row.message),
    session_id: row.ownerSessionId,
    created_at: row.waitingSince ? isoOf(row.waitingSince) : row.at.toISOString(),
    resolved_at: row.at.toISOString(),
    href: NEEDS_YOU_HREF.goal(row.goalId),
  }));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}
