/**
 * Review Center — core data helpers for the per-project review inbox.
 *
 * A review_item is "one thing a human needs to look at or decide on": an agent
 * output / decision / batch submitted for review (kinds `change` and `approval`
 * are folded in by adapters in a later pass — they keep their own tables). The
 * polymorphic `detail` jsonb carries the kind-specific payload. Mirrors the CR
 * core module (./change-requests.ts).
 */

import { changeRequests, connectorCalls, connectorHeldCalls, connectors, projectSessions, reviewItems } from '@kortix/db';
import { type AnyColumn, type SQL, and, desc, eq, getTableColumns, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { enrichPendingCallOnce } from '../connectors/approval-enrich-pending';
import { approvalNotExpired, isApprovalExpired } from '../connectors/approval-expiry';
import { captureException } from '../lib/sentry';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { type StatusRule, transitionStatus, transitionStatusAll } from '../shared/status-transition';
import { isUuid } from '../shared/validate';
import { snoozedBy } from './review-snooze';
import { humanReviewer } from './review-work';
import { changeRequestRowsVisible } from './change-requests';
import { raisedBySessionOf } from './review-item-origin';
import type { ProjectReadView } from './lib/project-read-view';
import {
  type ApprovalDecision,
  type PendingApprovalRow,
  resolveApprovalAs,
} from './lib/connector-approval-decision';
import {
  CALL_ID_PREFIX,
  CR_REVIEW_STATUS,
  adapterSourceForId,
  crOutcomeDetail,
  changeRequestRisk,
  changeRequestToReviewItem,
  connectorCallToReviewItem,
  decidedCallState,
} from './review-adapters';
import { RISK_RULES_VERSION } from './change-request-risk';
import {
  type ApprovalCaller,
  type ApprovalResolvers,
  approvalResolvers,
  approvalTargetOf,
  mayResolveApproval,
} from './lib/approval-authority';
import { openChangeRequestsWithOutdatedRisk, riskNeedsCompute, scheduleChangeRequestRisk } from './change-request-risk-compute';

type ReviewItemRow = typeof reviewItems.$inferSelect;
type ChangeRequestRow = typeof changeRequests.$inferSelect;
type ConnectorCallRow = typeof connectorCalls.$inferSelect;

export type ReviewSegment = 'needs_you' | 'waiting' | 'done';

/** What one caller may do with one pending connector call (KRTX-1724). */
export interface ConnectorCallVerdict {
  canResolve: boolean;
  resolvers: ApprovalResolvers;
}
export type ReviewVerdict = 'approve' | 'reject' | 'changes' | 'answer' | 'dismiss';

/** Kinds an agent may submit. `change`/`approval` come from adapters, not submit. */
export const SUBMITTABLE_KINDS = ['output', 'decision', 'batch'] as const;
export type SubmittableKind = (typeof SUBMITTABLE_KINDS)[number];

const VERDICT_STATUS: Record<ReviewVerdict, ReviewItemRow['status']> = {
  approve: 'approved',
  reject: 'rejected',
  changes: 'changes_requested',
  answer: 'done',
  dismiss: 'dismissed',
};

/** The statuses that belong to each inbox segment. */
export function statusesForSegment(segment: ReviewSegment): ReviewItemRow['status'][] {
  if (segment === 'needs_you') return ['needs_you'];
  if (segment === 'waiting') return ['waiting'];
  return ['approved', 'changes_requested', 'rejected', 'done', 'dismissed'];
}

export function isReviewVerdict(value: unknown): value is ReviewVerdict {
  return (
    value === 'approve' ||
    value === 'reject' ||
    value === 'changes' ||
    value === 'answer' ||
    value === 'dismiss'
  );
}

export function isSubmittableKind(value: unknown): value is SubmittableKind {
  return value === 'output' || value === 'decision' || value === 'batch';
}

export function serializeReviewItem(row: ReviewItemRow) {
  return {
    review_item_id: row.reviewItemId,
    account_id: row.accountId,
    project_id: row.projectId,
    origin_session_id: row.originSessionId,
    kind: row.kind,
    status: row.status,
    risk: row.risk,
    source: row.source,
    title: row.title,
    summary: row.summary,
    detail: row.detail ?? {},
    agent: row.agent,
    created_by: row.createdBy,
    acted_by: row.actedBy,
    acted_at: row.actedAt?.toISOString() ?? null,
    feedback: row.feedback,
    metadata: row.metadata ?? {},
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/**
 * One native review item by id, scoped to its project. A non-uuid id can never
 * match the uuid column — Postgres would answer 22P02 and the request would
 * die as a 500 (KRTX-2442: a client sent `nonexistent-item` to the act and
 * bulk endpoints). Answer like a miss instead, the same contract `getInboxItem`
 * keeps for an id that is not a uuid.
 */
export async function getReviewItemById(reviewItemId: string, projectId: string, view?: ReadView, closing?: { userId: string }) {
  if (!isUuid(reviewItemId)) return null;
  const [row] = await db
    .select()
    .from(reviewItems)
    .where(and(
      eq(reviewItems.reviewItemId, reviewItemId),
      eq(reviewItems.projectId, projectId),
      view ? reviewRowsVisible(view, closing) : sql`${reviewItems.metadata} -> 'work' is null`,
    ))
    .limit(1);
  return row ?? null;
}

/** `GET /review/items` page size: the default, and the ceiling above which the
 *  route answers 400 (the 2026-09-16 rule: every list ships bounded). */
export const REVIEW_PAGE_DEFAULT_LIMIT = 50;
export const REVIEW_PAGE_MAX_LIMIT = 200;

/** The segment a review status belongs to (the inverse of `statusesForSegment`). */
export function segmentForStatus(status: ReviewItemRow['status']): ReviewSegment {
  return status === 'needs_you' || status === 'waiting' ? status : 'done';
}

/**
 * Inbox order: segment (Needs you, Waiting, Done), then newest first. A list
 * without a segment therefore starts with every pending item, so a client that
 * derives its segments from page one (an older app) still sees all of them.
 * Ties break on the source, then on the raw id (a uuid: Postgres and
 * JavaScript order it the same way).
 */
const SEGMENT_RANK: Record<ReviewSegment, number> = { needs_you: 0, waiting: 1, done: 2 };
const SOURCE_RANK = { native: 0, change_request: 1, connector_call: 2 } as const;

/** One item's place in the inbox order. `at` is `created_at` at microsecond
 *  precision: a millisecond cursor skips rows that share the millisecond. */
export interface InboxCursor {
  rank: number;
  at: string;
  source: number;
  id: string;
}

const MICRO_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeInboxCursor(cursor: InboxCursor): string {
  return Buffer.from(
    JSON.stringify([cursor.rank, cursor.at, cursor.source, cursor.id]),
  ).toString('base64url');
}

/** Null for anything that is not a cursor this API issued (the route answers 400). */
export function decodeInboxCursor(raw: string): InboxCursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 4) return null;
    const [rank, at, source, id] = value;
    if (![0, 1, 2].includes(rank) || ![0, 1, 2].includes(source)) return null;
    if (typeof at !== 'string' || !MICRO_ISO_RE.test(at)) return null;
    if (!isUuid(id)) return null;
    return { rank, at, source, id };
  } catch {
    return null;
  }
}

function compareInboxOrder(a: InboxCursor, b: InboxCursor): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.at !== b.at) return a.at < b.at ? 1 : -1;
  if (a.source !== b.source) return a.source - b.source;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

/** `created_at` as `YYYY-MM-DDTHH:MM:SS.ffffffZ`, the cursor's spelling. */
const microIso = (column: AnyColumn | SQL) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The SQL twin of `SEGMENT_RANK` over one source's status column. */
function rankSql(column: AnyColumn | SQL, statusesFor: (segment: ReviewSegment) => string[]): SQL {
  return sql`(case when ${inArray(sql`${column}`, statusesFor('needs_you'))} then 0 when ${inArray(sql`${column}`, statusesFor('waiting'))} then 1 else 2 end)`;
}

/** Rows strictly after `after` in the inbox order, for one SQL source. */
function afterCursorSql(
  after: InboxCursor | null | undefined,
  source: number,
  rank: SQL,
  at: AnyColumn | SQL,
  id: AnyColumn,
): SQL | undefined {
  if (!after) return undefined;
  const ts = sql`${after.at}::timestamptz`;
  const tie =
    source > after.source
      ? sql`true`
      : source < after.source
        ? sql`false`
        : sql`${id} < ${after.id}::uuid`;
  return sql`(${rank} > ${after.rank} or (${rank} = ${after.rank} and (${at} < ${ts} or (${at} = ${ts} and ${tie}))))`;
}

/**
 * The time a row sorts by within its segment: pending rows by when they were
 * raised, decided rows (Done) by when they were decided, newest first.
 */
const nativeSortTime = sql`(case when ${reviewItems.status} in ('needs_you', 'waiting') then ${reviewItems.createdAt} else coalesce(${reviewItems.actedAt}, ${reviewItems.createdAt}) end)`;
const changeSortTime = sql`(case when ${changeRequests.status} = 'open' then ${changeRequests.createdAt} else coalesce(${changeRequests.mergedAt}, ${changeRequests.closedAt}, ${changeRequests.createdAt}) end)`;

/** The CR statuses whose inbox status falls in `segment` (`CR_REVIEW_STATUS`). */
export function changeRequestStatusesForSegment(
  segment: ReviewSegment,
): ChangeRequestRow['status'][] {
  return (Object.keys(CR_REVIEW_STATUS) as ChangeRequestRow['status'][]).filter(
    (status) => segmentForStatus(CR_REVIEW_STATUS[status]) === segment,
  );
}

/** What one page of the inbox is filtered to. */
export interface InboxQuery {
  segment?: ReviewSegment;
  kind?: ReviewItemRow['kind'];
  /** Only the items that one session raised (`origin_session_id`). */
  sessionId?: string;
  /** Only the items whose session runs one of these agents, as stored (`storedAgentNames`). */
  agents?: readonly string[];
  /** Default `REVIEW_PAGE_DEFAULT_LIMIT`. The route enforces the ceiling. */
  limit?: number;
  after?: InboxCursor | null;
}

/** A row plus its `created_at` at microsecond precision (`microIso`). */
type Sortable<T> = T & { sortAt?: string };

/** A pending connector call, with the facts of its session the approval rule reads. */
export type PendingConnectorCall = Sortable<ConnectorCallRow> & {
  sessionCreatedBy?: string | null;
  sessionOrigin?: string | null;
  /** The connector's display name ("GitHub"). */
  connectorName?: string | null;
};

/**
 * One inbox source (native items, change requests, connector approvals). Each is
 * fetched INDEPENDENTLY and folded in memory — there is no SQL join. The two
 * sources that keep history (native items, change requests) apply the query in
 * SQL and return at most `limit + 1` rows. Pending connector calls are read
 * whole: they are not history, and their segment depends on the caller.
 */
export interface InboxSources {
  native: (query: InboxQuery & { limit: number }) => Promise<Sortable<ReviewItemRow>[]>;
  changeRequests: (
    query: InboxQuery & { limit: number },
  ) => Promise<Sortable<ChangeRequestRow>[]>;
  connectorApprovals: () => Promise<PendingConnectorCall[]>;
  /**
   * Open change requests, on any page, whose stored rating is missing or
   * outdated (`openChangeRequestsWithOutdatedRisk`). Each read queues their
   * computation, so every open change is rated within a few polls, not only
   * the rows of the loaded page.
   */
  outdatedRisk?: () => Promise<string[]>;
}

/**
 * Run one inbox source, degrading a failure to an empty contribution.
 *
 * The Review Center polls this endpoint, so one flaky source must NEVER 500
 * the whole inbox. The recurring real-world cause is schema/enum drift on a DB
 * the API code has outrun (e.g. `review_items` not yet migrated, or an
 * `connector_call_status` value the deployed enum lacks): that throws a
 * Postgres error which — unguarded — took the entire response down. We surface
 * the failure to Sentry (so the drift is still visible and fixable) but return
 * `[]` for that source and keep serving the sources that DO work.
 */
async function safeSource<T>(label: string, run: () => Promise<T[]>): Promise<T[]> {
  try {
    return await run();
  } catch (error) {
    console.error(`[review-items] inbox source "${label}" failed; degrading to empty`, error);
    captureException(error, { reviewInboxSource: label });
    return [];
  }
}

/** Map rows to DTOs, skipping (not throwing on) any single row that fails to serialize. */
function safeMap<T, R>(label: string, rows: T[], fn: (row: T) => R): R[] {
  const out: R[] = [];
  for (const row of rows) {
    try {
      out.push(fn(row));
    } catch (error) {
      console.error(`[review-items] failed to serialize a "${label}" row; skipping`, error);
      captureException(error, { reviewInboxSource: label, phase: 'serialize' });
    }
  }
  return out;
}

/**
 * A change request as an inbox item. A missing, outdated or old rating is
 * queued for computation: the next read shows the new one. The list and the
 * read by id (the pane's link to a change past the loaded pages) both go
 * through here, so opening a change never leaves it on "Checking risk…".
 */
export function changeRequestInboxItem(
  row: ChangeRequestRow,
  scheduleRisk: (crId: string) => void = scheduleChangeRequestRisk,
): ReturnType<typeof changeRequestToReviewItem> {
  if (riskNeedsCompute(row)) scheduleRisk(row.crId);
  return changeRequestToReviewItem(row);
}

// `can_resolve` + `resolvers` are set on connector calls only.
type InboxItem = ReturnType<typeof serializeReviewItem> & {
  origin_session_title?: string | null;
  can_resolve?: boolean;
  resolvers?: ApprovalResolvers | null;
  snooze?: { until: string | null } | null;
};

/**
 * One page of the inbox read model: native review items UNIONed with adapted
 * sources (Change Requests, pending connector calls), filtered to the query and
 * in inbox order. Returns already-serialized DTOs and the cursor of the next
 * page (null on the last page).
 *
 * The filters and the cursor apply here again over what the sources return:
 * this function is the specification, and the SQL only bounds the read. Every
 * source and every row is fault-isolated (see {@link safeSource} /
 * {@link safeMap}) so a partial failure degrades to a partial (or empty) inbox
 * rather than a 500. Pure over its injected `sources` — unit-testable without a DB.
 */
export async function collectInboxItems(
  sources: InboxSources,
  opts: InboxQuery & {
    /** The caller's resolve verdict for one pending call (`mayResolveApproval`)
     *  and who decides it. Undefined: no verdict, fail closed. */
    connectorCallVerdict?: (row: PendingConnectorCall) => ConnectorCallVerdict | undefined;
    /** Queues a change request's rating. Tests replace it. */
    scheduleRisk?: (crId: string) => void;
  } = {},
): Promise<{ items: InboxItem[]; nextCursor: string | null }> {
  const limit = opts.limit ?? REVIEW_PAGE_DEFAULT_LIMIT;
  const query = { ...opts, limit };
  const scheduleRisk = opts.scheduleRisk ?? scheduleChangeRequestRisk;
  const [nativeRows, crRows, execRows, outdatedRisk] = await Promise.all([
    safeSource('native', () => sources.native(query)),
    safeSource('change_requests', () => sources.changeRequests(query)),
    safeSource('connector_calls', sources.connectorApprovals),
    sources.outdatedRisk ? safeSource('outdated_risk', sources.outdatedRisk) : Promise.resolve([] as string[]),
  ]);
  const placed = (item: InboxItem, source: number, id: string, row: Sortable<{ createdAt: Date }>) => ({
    item,
    key: {
      rank: SEGMENT_RANK[segmentForStatus(item.status)],
      // A row read without `sortAt` (a unit-test fixture) sits at its millisecond.
      at: row.sortAt ?? row.createdAt.toISOString().replace(/Z$/, '000Z'),
      source,
      id,
    },
  });
  const all = [
    ...safeMap('native', nativeRows, (row) =>
      placed(serializeReviewItem(row), SOURCE_RANK.native, row.reviewItemId, row),
    ),
    // A missing or stale rating is computed in the background; this page
    // shows the stored one and the next poll the new one.
    ...safeMap('change_requests', crRows, (row) =>
      placed(changeRequestInboxItem(row, scheduleRisk), SOURCE_RANK.change_request, row.crId, row),
    ),
    ...safeMap('connector_calls', execRows, (row) =>
      placed(
        connectorCallToReviewItem(row, opts.connectorCallVerdict?.(row)),
        SOURCE_RANK.connector_call,
        row.executionId,
        row,
      ),
    ),
  ];
  // After the page's own rows: the open changes past it with an outdated rating.
  for (const crId of outdatedRisk) scheduleRisk(crId);
  const segmentStatuses = opts.segment ? statusesForSegment(opts.segment) : null;
  const matching = all
    .filter(
      ({ item, key }) =>
        (!segmentStatuses || segmentStatuses.includes(item.status)) &&
        (!opts.kind || item.kind === opts.kind) &&
        (!opts.sessionId || item.origin_session_id === opts.sessionId) &&
        (!opts.after || compareInboxOrder(key, opts.after) > 0),
    )
    .sort((a, b) => compareInboxOrder(a.key, b.key));
  const page = matching.slice(0, limit);
  return {
    items: page.map(({ item }) => item),
    nextCursor: matching.length > limit ? encodeInboxCursor(page[page.length - 1].key) : null,
  };
}

/**
 * Every pending connector call of the project, with the created-by and origin
 * of its session (the inputs of `approvalTargetOf`), in one read. The list and
 * the summary need the same rows.
 */
async function pendingConnectorCalls(
  projectId: string,
  view: ReadView,
  sessionId?: string,
  /** One call by id, expired or decided too: the by-id read reports either. */
  executionId?: string,
  agents?: readonly string[],
): Promise<PendingConnectorCall[]> {
  const rows = await db
    .select({
      call: connectorCalls,
      sortAt: microIso(connectorCalls.createdAt),
      sessionCreatedBy: projectSessions.createdBy,
      sessionOrigin: projectSessions.origin,
      connectorName: connectors.name,
    })
    .from(connectorCalls)
    .leftJoin(connectors, eq(connectors.connectorId, connectorCalls.connectorId))
    .leftJoin(
      projectSessions,
      and(
        eq(projectSessions.sessionId, sql`${connectorCalls.sessionId}::text`),
        eq(projectSessions.projectId, connectorCalls.projectId),
      ),
    )
    .where(
      and(
        eq(connectorCalls.projectId, projectId),
        executionId
          ? and(
              eq(connectorCalls.executionId, executionId),
              or(
                inArray(connectorCalls.status, ['pending_approval', 'expired']),
                // A decided gate; a real run never has an approver.
                and(
                  isNotNull(connectorCalls.approvedBy),
                  inArray(connectorCalls.status, ['ok', 'denied', 'approved']),
                ),
              ),
            )
          : and(eq(connectorCalls.status, 'pending_approval'), approvalNotExpired),
        sessionId ? sql`${connectorCalls.sessionId}::text = ${sessionId}` : undefined,
        agents ? inArray(projectSessions.agentName, [...agents]) : undefined,
        view.where(sql`${connectorCalls.sessionId}::text`, connectorCalls.actingUserId),
      ),
    );
  return rows.map((row) => ({
    ...row.call,
    sortAt: row.sortAt,
    sessionCreatedBy: row.sessionCreatedBy,
    sessionOrigin: row.sessionOrigin,
    connectorName: row.connectorName,
  }));
}

/**
 * The caller's verdict on each pending call: the resolve route's own rule
 * (`approvalCallerOf` + `mayResolveApproval`). It decides what this caller
 * sees: `args_preview` (email bodies, recipients, URLs) only for a human who
 * may resolve the exact call — the broad `project.review.read` leaf may list
 * the row, no more — plus `can_resolve` and the status (Needs you for a
 * resolver, Waiting for everyone else; KRTX-1724).
 */
async function connectorCallVerdicts(
  calls: PendingConnectorCall[],
  resolveCaller: () => Promise<ApprovalCaller>,
): Promise<(row: PendingConnectorCall) => ConnectorCallVerdict | undefined> {
  if (calls.length === 0) return () => undefined;
  const caller = await resolveCaller();
  return (row) => {
    const { origin, createdBy } = approvalTargetOf(row, {
      createdBy: row.sessionCreatedBy ?? null,
      origin: row.sessionOrigin ?? null,
    });
    const target = { targetSessionOrigin: origin, targetSessionCreatedBy: createdBy };
    return {
      canResolve: mayResolveApproval({ ...caller, ...target }).allowed,
      resolvers: approvalResolvers(target),
    };
  };
}

/**
 * The caller's read filter (`projectReadView`): a non-manager reads only the
 * items they created or whose origin session they may open. A change request
 * also needs both its branches visible (`changeRequestRowsVisible`).
 */
type ReadView = Pick<ProjectReadView, 'where' | 'allows' | 'refsWhere' | 'refsVisible'> & { workWhere?: SQL };

/**
 * Output discussions belong to the session, including when its creator has left a private channel.
 * `closing` (the act route, with the person who acts): an open output whose session was deleted is
 * hidden from every list, but it can still be decided. With no session left, its reviewer reads it.
 */
export function reviewRowsVisible(view: ReadView, closing?: { userId: string }) {
  const readsSession = view.where(reviewItems.originSessionId);
  const session =
    closing && readsSession
      ? or(readsSession, and(isNull(reviewItems.originSessionId), sql`${reviewItems.metadata} #>> '{work,reviewer_id}' = ${closing.userId}`))
      : readsSession;
  // Pending feedback requires a live destination. Keep completed history intact.
  // Outer columns render qualified: a bare `"project_id"` binds to `origin` (INC-2026-09-15).
  const destination = sql`(${qualifiedColumn(reviewItems.status)} not in ('needs_you', 'waiting') or exists (
    select 1 from ${projectSessions} as origin
    where origin.session_id = ${qualifiedColumn(reviewItems.originSessionId)}
      and origin.project_id = ${qualifiedColumn(reviewItems.projectId)}
      and jsonb_typeof(origin.metadata -> 'deletedAt') is distinct from 'string'
  ))`;
  return or(
    and(sql`${reviewItems.metadata} -> 'work' is not null`, closing ? undefined : destination, session, view.workWhere),
    and(sql`${reviewItems.metadata} -> 'work' is null`, view.where(reviewItems.originSessionId, reviewItems.createdBy)),
  );
}

/** Assignment and the reviewer's own snooze affect the queue and its counts before pagination. Legacy rows retain their status. */
function statusForReviewer(caller: ApprovalCaller) {
  return sql<ReviewItemRow['status']>`case
    when ${reviewItems.status} = 'needs_you' and (${snoozedBy(humanReviewer(caller))}
      or (${reviewItems.metadata} -> 'work' is not null
        and ${reviewItems.metadata} #>> '{work,reviewer_id}' is distinct from ${humanReviewer(caller)}::text))
      then 'waiting' else ${reviewItems.status} end`;
}

/**
 * `statusForReviewer(caller) in statuses`, plus the plain status filter it
 * implies, so the planner keeps idx_review_items_project_status: the CASE only
 * turns a `needs_you` row into `waiting`.
 */
function reviewerStatusIn(status: SQL, statuses: readonly ReviewItemRow['status'][]) {
  const stored = statuses.includes('waiting') ? [...new Set([...statuses, 'needs_you' as const])] : [...statuses];
  return and(inArray(reviewItems.status, stored), inArray(status, statuses));
}

/** Needs you reads at most this many rows per source on each poll. */
const OPEN_SUMMARY_LIMIT = 500;

/**
 * Open decisions for Needs you. Only read the fields the feed displays.
 * A badge poll must never walk pages of file previews or schedule risk jobs.
 * Use the same assignment, branch and session gates as the full inbox.
 */
export async function openReviewSummaries(
  projectId: string,
  resolveCaller: () => Promise<ApprovalCaller>,
  view: ReadView,
  mayAct: boolean,
) {
  const caller = await resolveCaller();
  const [native, changes, calls] = await Promise.all([
    mayAct ? db.select({
      review_item_id: reviewItems.reviewItemId,
      origin_session_id: reviewItems.originSessionId,
      title: reviewItems.title,
      summary: sql<string>`left(${reviewItems.summary}, 300)`,
      kind: reviewItems.kind,
      risk: reviewItems.risk,
      reviewer_id: sql<string | null>`${reviewItems.metadata} #>> '{work,reviewer_id}'`,
      created: reviewItems.createdAt,
    }).from(reviewItems).where(and(
      eq(reviewItems.projectId, projectId),
      reviewerStatusIn(statusForReviewer(caller), statusesForSegment('needs_you')),
      reviewRowsVisible(view),
    )).orderBy(desc(reviewItems.createdAt)).limit(OPEN_SUMMARY_LIMIT) : [],
    mayAct ? db.select({
      id: changeRequests.crId,
      origin_session_id: changeRequests.originSessionId,
      title: changeRequests.title,
      description: sql<string | null>`left(${changeRequests.description}, 300)`,
      status: changeRequests.status,
      headCommitSha: changeRequests.headCommitSha,
      // The rating and the agent's summary, without the replies and the notes next to them.
      metadata: sql<Record<string, unknown>>`jsonb_build_object(
        'risk', ${changeRequests.metadata} -> 'risk',
        'risk_override', ${changeRequests.metadata} -> 'risk_override',
        'outcome', jsonb_build_object('summary', left(${changeRequests.metadata} #>> '{outcome,summary}', 300)))`,
      created: changeRequests.createdAt,
    }).from(changeRequests).where(and(
      eq(changeRequests.projectId, projectId),
      inArray(changeRequests.status, changeRequestStatusesForSegment('needs_you')),
      changeRequestRowsVisible(view),
    )).orderBy(desc(changeRequests.createdAt)).limit(OPEN_SUMMARY_LIMIT) : [],
    pendingConnectorCalls(projectId, view),
  ]);
  const verdict = await connectorCallVerdicts(calls, async () => caller);
  return [
    ...native.map(({ created, ...row }) => ({
      ...row, detail: null, created_at: created.toISOString(), acted_at: null,
    })),
    ...changes.map(({ id, description, created, status, headCommitSha, metadata, ...row }) => ({
      ...row, review_item_id: `cr:${id}`, summary: '', detail: { description, ...crOutcomeDetail(metadata) },
      risk: changeRequestRisk({ status, headCommitSha, metadata }),
      created_at: created.toISOString(), acted_at: null,
    })),
    ...calls.filter(call => verdict(call)?.canResolve).map(call => connectorCallToReviewItem(call, verdict(call))),
  ];
}

/** One page of the project's inbox for the caller (`GET /review/items`). */
export async function listInboxItems(
  projectId: string,
  query: InboxQuery,
  resolveCaller: () => Promise<ApprovalCaller>,
  view: ReadView,
) {
  const calls = await safeSource('connector_calls', () =>
    pendingConnectorCalls(projectId, view, query.sessionId, undefined, query.agents),
  );
  const caller = await resolveCaller();
  const status = statusForReviewer(caller);
  const nativeRank = rankSql(status, statusesForSegment);
  const crRank = rankSql(changeRequests.status, changeRequestStatusesForSegment);
  return collectInboxItems(
    {
      native: (q) =>
        db
          .select({ ...getTableColumns(reviewItems), status, sortAt: microIso(nativeSortTime) })
          .from(reviewItems)
          .where(
            and(
              eq(reviewItems.projectId, projectId),
              q.segment ? reviewerStatusIn(status, statusesForSegment(q.segment)) : undefined,
              q.kind ? eq(reviewItems.kind, q.kind) : undefined,
              q.sessionId ? eq(reviewItems.originSessionId, q.sessionId) : undefined,
              // An item with no session keeps the name it was submitted with.
              q.agents
                ? or(raisedBySessionOf(reviewItems.originSessionId, q.agents), and(isNull(reviewItems.originSessionId), inArray(reviewItems.agent, [...q.agents])))
                : undefined,
              reviewRowsVisible(view),
              afterCursorSql(
                q.after,
                SOURCE_RANK.native,
                nativeRank,
                nativeSortTime,
                reviewItems.reviewItemId,
              ),
            ),
          )
          .orderBy(nativeRank, desc(nativeSortTime), desc(reviewItems.reviewItemId))
          .limit(q.limit + 1),
      changeRequests: async (q) => {
        if (q.kind && q.kind !== 'change') return [];
        const statuses = q.segment ? changeRequestStatusesForSegment(q.segment) : null;
        if (statuses?.length === 0) return [];
        return db
          .select({ ...getTableColumns(changeRequests), sortAt: microIso(changeSortTime) })
          .from(changeRequests)
          .where(
            and(
              eq(changeRequests.projectId, projectId),
              statuses ? inArray(changeRequests.status, statuses) : undefined,
              q.sessionId ? eq(changeRequests.originSessionId, q.sessionId) : undefined,
              q.agents ? raisedBySessionOf(changeRequests.originSessionId, q.agents) : undefined,
              changeRequestRowsVisible(view),
              afterCursorSql(
                q.after,
                SOURCE_RANK.change_request,
                crRank,
                changeSortTime,
                changeRequests.crId,
              ),
            ),
          )
          .orderBy(crRank, desc(changeSortTime), desc(changeRequests.crId))
          .limit(q.limit + 1);
      },
      connectorApprovals: async () => calls,
      outdatedRisk: () =>
        openChangeRequestsWithOutdatedRisk(projectId, view.where(changeRequests.originSessionId, changeRequests.createdBy)),
    },
    {
      ...query,
      connectorCallVerdict: await connectorCallVerdicts(calls, async () => caller),
    },
  );
}

/**
 * One inbox item by its id, in the shape and with the verdict the list gives
 * it: a native id, `cr:<cr_id>` or `call:<execution_id>`. The list is
 * bounded, so a link to an item (a change request's `?id=cr:…`) must not
 * depend on that item being on a loaded page. A connector call is in the
 * inbox while it is pending, reads `expired` once its window closed, and reads
 * `approved` / `rejected` once a human decided it (with `detail.run` when
 * Kortix runs the held call); null for anything else, and
 * for an id that is not a uuid.
 */
export async function getInboxItem(
  projectId: string,
  id: string,
  resolveCaller: () => Promise<ApprovalCaller>,
  view: ReadView,
): Promise<InboxItem | (Omit<InboxItem, 'status'> & { status: 'expired' }) | null> {
  const source = adapterSourceForId(id);
  const rawId = source ? id.slice(id.indexOf(':') + 1) : id;
  if (!isUuid(rawId)) return null;
  if (source === 'cr') {
    const [row] = await db
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.crId, rawId), eq(changeRequests.projectId, projectId)))
      .limit(1);
    if (!row || !(await view.allows({ sessionId: row.originSessionId, createdBy: row.createdBy }))) return null;
    // A request reads its branches: one that names a branch the caller may not open is not theirs to read (`readableCr`).
    if (!(await view.refsVisible(row.baseRef, row.headRef))) return null;
    return changeRequestInboxItem(row, scheduleChangeRequestRisk);
  }
  if (source === 'call') {
    const [call] = await pendingConnectorCalls(projectId, view, undefined, rawId);
    if (!call) return null;
    const verdict = await connectorCallVerdicts([call], resolveCaller);
    const options = verdict(call);
    // An `approved` gate held its input: its run says what happened.
    const [run] =
      call.status === 'approved'
        ? await db
            .select({
              state: connectorHeldCalls.state,
              finishedAt: connectorHeldCalls.finishedAt,
              outcome: connectorHeldCalls.outcome,
            })
            .from(connectorHeldCalls)
            .where(eq(connectorHeldCalls.executionId, call.executionId))
            .limit(1)
        : [];
    const decided = decidedCallState(call, new Date(), run);
    if (decided) {
      const item = connectorCallToReviewItem(call, options);
      return {
        ...item,
        status: decided.status,
        summary: decided.summary,
        can_resolve: false,
        acted_by: call.approvedBy,
        acted_at: decided.detail.decided_at,
        detail: { ...item.detail, ...decided.detail },
      };
    }
    // A row held before its action had an enricher reads its content once,
    // here, for a viewer who may see it (approval-enrich-pending.ts).
    if (options?.canResolve) call.resultSummary = await enrichPendingCallOnce(call);
    const item = connectorCallToReviewItem(call, options);
    // Past its window: nobody can decide it any more (connectors/approval-expiry.ts).
    return isApprovalExpired(call) ? { ...item, status: 'expired', can_resolve: false } : item;
  }
  const row = await getReviewItemById(rawId, projectId, view);
  if (!row || !(await view.allows({ sessionId: row.originSessionId, createdBy: row.metadata?.work ? null : row.createdBy }))) return null;
  return serializeReviewItem(row);
}

/**
 * The counts the always-mounted surfaces show (the web sidebar, footer,
 * settings and Sessions page, the mobile project root): how many items wait on
 * the caller (`needs_you`), in total and by originating session. Counted in
 * SQL, so the cost does not grow with the inbox history. Pending connector
 * calls take the list's verdict, so a call the caller may not resolve counts
 * nowhere (it is Waiting). An item with no session counts in the total only.
 * `mayAct` false (no `project.review.act`): native items and change requests
 * wait on someone else, as Needs you has it, and count in neither.
 * Same fault isolation as the list.
 */
export async function reviewSummary(
  projectId: string,
  resolveCaller: () => Promise<ApprovalCaller>,
  view: ReadView,
  mayAct = true,
): Promise<{
  needs_you_total: number;
  needs_you_by_session: Record<string, number>;
  segment_totals: { waiting: number; done: number };
}> {
  const caller = await resolveCaller();
  const status = statusForReviewer(caller);
  const [nativeCounts, crCounts, calls, waiting, done] = await Promise.all([
    safeSource('native', async () =>
      !mayAct ? [] : db
        .select({ sessionId: reviewItems.originSessionId, count: sql<number>`count(*)::int` })
        .from(reviewItems)
        .where(
          and(
            eq(reviewItems.projectId, projectId),
            reviewerStatusIn(status, statusesForSegment('needs_you')),
            reviewRowsVisible(view),
          ),
        )
        .groupBy(reviewItems.originSessionId),
    ),
    safeSource('change_requests', async () =>
      !mayAct ? [] : db
        .select({ sessionId: changeRequests.originSessionId, count: sql<number>`count(*)::int` })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.projectId, projectId),
            inArray(changeRequests.status, changeRequestStatusesForSegment('needs_you')),
            changeRequestRowsVisible(view),
          ),
        )
        .groupBy(changeRequests.originSessionId),
    ),
    safeSource('connector_calls', () => pendingConnectorCalls(projectId, view)),
    segmentTotal(projectId, 'waiting', view, status),
    segmentTotal(projectId, 'done', view, status),
  ]);
  const verdict = await connectorCallVerdicts(calls, async () => caller);
  const resolvable = calls.filter((call) => verdict(call)?.canResolve === true);
  const callCounts = resolvable.map((call) => ({ sessionId: call.sessionId, count: 1 }));
  let total = 0;
  const bySession: Record<string, number> = {};
  for (const { sessionId, count } of [...nativeCounts, ...crCounts, ...callCounts]) {
    total += count;
    if (sessionId) bySession[sessionId] = (bySession[sessionId] ?? 0) + count;
  }
  return {
    needs_you_total: total,
    needs_you_by_session: bySession,
    // A pending call the caller may not resolve waits on someone else: Waiting.
    segment_totals: { waiting: waiting + calls.length - resolvable.length, done },
  };
}

/**
 * How many review items and change requests one segment holds, for the Review
 * page's view menu (an empty view is not offered). Connector calls that were
 * decided are not counted: they are not change requests or review items.
 */
async function segmentTotal(projectId: string, segment: 'waiting' | 'done', view: ReadView, status: SQL): Promise<number> {
  const [native, crs] = await Promise.all([
    safeSource('native', () =>
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(reviewItems)
        .where(
          and(
            eq(reviewItems.projectId, projectId),
            reviewerStatusIn(status, statusesForSegment(segment)),
            reviewRowsVisible(view),
          ),
        ),
    ),
    safeSource('change_requests', () =>
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.projectId, projectId),
            inArray(changeRequests.status, changeRequestStatusesForSegment(segment)),
            changeRequestRowsVisible(view),
          ),
        ),
    ),
  ]);
  return (native[0]?.count ?? 0) + (crs[0]?.count ?? 0);
}

export interface InsertReviewItemInput {
  accountId: string;
  projectId: string;
  kind: SubmittableKind;
  title: string;
  summary?: string;
  risk?: ReviewItemRow['risk'];
  detail?: Record<string, unknown>;
  agent?: string;
  source?: ReviewItemRow['source'];
  originSessionId?: string | null;
  createdBy: string;
}

export async function insertReviewItem(input: InsertReviewItemInput) {
  const [row] = await db
    .insert(reviewItems)
    .values({
      accountId: input.accountId,
      projectId: input.projectId,
      kind: input.kind,
      status: 'needs_you',
      risk: input.risk ?? 'none',
      source: input.source ?? 'agent',
      title: input.title,
      summary: input.summary ?? '',
      detail: input.detail ?? {},
      agent: input.agent ?? '',
      originSessionId: input.originSessionId ?? null,
      createdBy: input.createdBy,
    })
    .returning();
  return row;
}

/**
 * A verdict decides an open item once. It is a compare-and-set on the open
 * statuses (`shared/status-transition.ts`): a second reviewer, a Slack click
 * and a web click that race, or a re-click on an old card, find the item
 * decided and change nothing, so a human decision is never silently reversed
 * and `acted_by` / `feedback` keep the first decider's values.
 */
const OPEN_REVIEW_STATUSES = ['needs_you', 'waiting'] as const satisfies readonly ReviewItemRow['status'][];

function verdictRule(verdict: ReviewVerdict): StatusRule {
  return { from: OPEN_REVIEW_STATUSES, to: VERDICT_STATUS[verdict] };
}

/**
 * Apply a human verdict to one open item, recording who acted, when, and any
 * note. Null when the item does not exist or is already decided.
 */
export async function applyVerdict(
  reviewItemId: string,
  projectId: string,
  opts: { verdict: ReviewVerdict; feedback?: string | null; actingUserId: string },
): Promise<ReviewItemRow | null> {
  // Same 22P02 contract as `getReviewItemById`: a non-uuid id is a miss (KRTX-2442).
  if (!isUuid(reviewItemId)) return null;
  const now = new Date();
  const moved = await transitionStatus(reviewItems, reviewItems.status, verdictRule(opts.verdict), {
    where: and(eq(reviewItems.reviewItemId, reviewItemId), eq(reviewItems.projectId, projectId), sql`${reviewItems.metadata} -> 'work' is null`),
    set: { actedBy: opts.actingUserId, actedAt: now, feedback: opts.feedback ?? null, updatedAt: now },
  });
  return moved.applied ? moved.row : null;
}

/** Apply the same verdict to many open items at once (multi-select bulk). */
export async function bulkApplyVerdict(
  reviewItemIds: string[],
  projectId: string,
  opts: { verdict: ReviewVerdict; actingUserId: string; view?: ReadView },
): Promise<ReviewItemRow[]> {
  // An id that is not a uuid would make the whole batch die on the uuid cast
  // (22P02, KRTX-2442): drop it and apply the verdict to the rest.
  const ids = reviewItemIds.filter((id) => isUuid(id));
  if (ids.length === 0) return [];
  const now = new Date();
  return transitionStatusAll(reviewItems, reviewItems.status, verdictRule(opts.verdict), {
    where: and(eq(reviewItems.projectId, projectId), inArray(reviewItems.reviewItemId, ids), opts.view && reviewRowsVisible(opts.view), sql`${reviewItems.metadata} -> 'work' is null`),
    set: { actedBy: opts.actingUserId, actedAt: now, updatedAt: now },
  });
}

async function missedReviewItems(ids: string[], projectId: string, view?: ReadView) {
  const valid = ids.filter((id) => isUuid(id));
  if (valid.length === 0) return new Map<string, BulkResultCode>();
  const rows = await db
    .select({ id: reviewItems.reviewItemId, work: sql<boolean>`${reviewItems.metadata} -> 'work' is not null` })
    .from(reviewItems)
    .where(and(
      eq(reviewItems.projectId, projectId),
      inArray(reviewItems.reviewItemId, valid),
      view && reviewRowsVisible(view),
    ));
  return new Map<string, BulkResultCode>(rows.map((row) => [row.id, row.work ? 'not_bulk_actionable' : 'already_resolved']));
}

export const BULK_MAX_IDS = 50;

/** Why one bulk id was refused. The route's OpenAPI enum reads this list. */
export const BULK_RESULT_CODES = [
  'expired',
  'already_resolved',
  'preview_unavailable',
  'forbidden',
  'not_found',
  'not_bulk_actionable',
] as const;

export type BulkResultCode = (typeof BULK_RESULT_CODES)[number];

export interface BulkResult {
  id: string;
  ok: boolean;
  code?: BulkResultCode;
}

/**
 * Bulk act across sources. Native ids update in one statement; each `call:` id
 * goes through `resolveApprovalAs`, one at a time, so one refusal never stops
 * the rest. `cr:` ids, and a call under a verdict other than approve/reject,
 * are `not_bulk_actionable`. One result per requested id, in request order.
 */
export async function bulkActReview(
  ids: string[],
  projectId: string,
  opts: {
    verdict: ReviewVerdict;
    accountId: string;
    caller: ApprovalCaller;
    view?: ReadView;
    auditSource: string;
    updateStaleCard?: (row: PendingApprovalRow, decision: ApprovalDecision) => Promise<void>;
  },
): Promise<{ rows: ReviewItemRow[]; results: BulkResult[] }> {
  const nativeIds = ids.filter((id) => adapterSourceForId(id) === null);
  const rows = nativeIds.length
    ? await bulkApplyVerdict(nativeIds, projectId, { verdict: opts.verdict, actingUserId: opts.caller.callerUserId, view: opts.view })
    : [];
  const updated = new Set(rows.map((row) => row.reviewItemId));
  const missed = nativeIds.filter((id) => !updated.has(id));
  const missedCodes = await missedReviewItems(missed, projectId, opts.view);
  const decision: ApprovalDecision | null =
    opts.verdict === 'approve' ? 'approve' : opts.verdict === 'reject' ? 'deny' : null;
  const results: BulkResult[] = [];
  for (const id of ids) {
    const source = adapterSourceForId(id);
    if (source === null) {
      results.push(
        updated.has(id)
          ? { id, ok: true }
          : { id, ok: false, code: missedCodes.get(id) ?? 'not_found' },
      );
      continue;
    }
    if (source === 'cr' || !decision) {
      results.push({ id, ok: false, code: 'not_bulk_actionable' });
      continue;
    }
    const executionId = id.slice(CALL_ID_PREFIX.length);
    if (!isUuid(executionId)) {
      results.push({ id, ok: false, code: 'not_found' });
      continue;
    }
    const { outcome } = await resolveApprovalAs({
      projectId,
      accountId: opts.accountId,
      executionId,
      decision,
      note: '',
      caller: opts.caller,
      auditSource: opts.auditSource,
      updateStaleCard: opts.updateStaleCard && ((row) => opts.updateStaleCard!(row, decision)),
    });
    results.push(outcome === 'resolved' ? { id, ok: true } : { id, ok: false, code: outcome });
  }
  return { rows, results };
}

/**
 * Every open change the caller may read that is low risk and ready to merge
 * now, on any page: rated low for its current head under the current rules,
 * ready and unblocked, and no person set it above low for that head. "Low
 * risk N" and Merge all count from it.
 */
export async function lowRiskReadyTotal(projectId: string, view: ReadView): Promise<number> {
  const risk = sql`${changeRequests.metadata} -> 'risk'`;
  const override = sql`${changeRequests.metadata} -> 'risk_override'`;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        isNotNull(changeRequests.headCommitSha),
        sql`${risk} ->> 'level' = 'low'`,
        sql`${risk} ->> 'ready' = 'true'`,
        sql`coalesce(jsonb_typeof(${risk} -> 'blocked'), 'null') = 'null'`,
        sql`${risk} ->> 'head_sha' = ${changeRequests.headCommitSha}`,
        sql`${risk} ->> 'rules_version' = ${String(RISK_RULES_VERSION)}`,
        sql`not (coalesce(${override} ->> 'head_sha', '') = ${changeRequests.headCommitSha} and coalesce(${override} ->> 'level', 'low') <> 'low')`,
        view.where(changeRequests.originSessionId, changeRequests.createdBy),
      ),
    );
  return Number(row?.n ?? 0);
}
