/**
 * The two review jobs' passes over the database (flag `review_automation`):
 *
 * - `runReviewRemindersTick`: the `review_waiting` reminders.
 * - `runReviewStaleDismissTick`: dismiss changes that waited too long.
 *
 * The rules are pure, in `review-waiting.ts`. Every bit of state is in the
 * database: the inbox dedupe key, and on each change request
 * `metadata.review_clock`, `metadata.review_reminders` and
 * `metadata.auto_dismissed`, each written by an atomic one-key jsonb merge
 * that leaves `updated_at` alone (bookkeeping, not activity). A new leader
 * continues where the last one stopped.
 *
 * Bounded per tick: at most {@link MAX_PROJECTS_PER_TICK} projects with the
 * flag on, {@link MAX_CHANGES_PER_PROJECT} open changes per project. Only the
 * leader runs these, and a change moves only through guarded writes (the
 * status transition, `status = 'open'` on every metadata write), so no row
 * lock is needed: a person who merges or dismisses at the same moment wins.
 */
import { accountMembers, changeRequests, sessionSandboxes } from '@kortix/db';
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { PROJECT_ACTIONS } from '../iam/actions';
import { logger } from '../lib/logger';
import { filterProjectRecipients, loadSessionAccessRows, maySeeSessions, type SessionAccessRow } from '../notifications/access';
import { deliver } from '../notifications/notifier';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { closeChangeRequest } from './change-requests';
import { reviewPolicyOfMetadata, type ReviewPolicy } from './review-policy';
import {
  REVIEW_WAITING_KIND,
  dueStage,
  firstSeenToStore,
  isLowRiskReady,
  isReminderWindow,
  lastActivityAt,
  nextReviewClock,
  reviewWaitingDedupeKey,
  reviewWaitingText,
  stageRecipients,
  staleDismissDecision,
  waitingStage,
  type AutoDismissed,
  type ReminderStage,
  type ReviewReminderState,
  type WaitingChange,
} from './review-waiting';
import { RUNNING_SANDBOX_STATUSES, storedSandboxTurns } from './session-turn-ledger';

export const MAX_PROJECTS_PER_TICK = 200;
export const MAX_CHANGES_PER_PROJECT = 500;
const MEMBER_SCAN_LIMIT = 2000;

interface FlaggedProject {
  projectId: string;
  accountId: string;
  policy: ReviewPolicy;
  /** `change_request_lifecycle` is on: change-request-expiry closes session-opened changes, not the dismiss job. */
  lifecycleOn: boolean;
}

interface OpenChange extends WaitingChange {
  projectId: string;
  accountId: string;
  originSessionId: string | null;
  createdBy: string;
}

/** Projects with `review_automation` on, oldest first. The SQL prefilter matches only a stored `true`; the flag's default is off. */
async function flaggedProjects(): Promise<FlaggedProject[]> {
  const rows = await db
    .select({ projectId: projectsView.projectId, accountId: projectsView.accountId, metadata: projectsView.metadata })
    .from(projectsView)
    .where(sql`${projectsView.metadata} -> 'experimental' ->> 'review_automation' = 'true'`)
    .orderBy(asc(projectsView.createdAt))
    .limit(MAX_PROJECTS_PER_TICK);
  return rows.flatMap((row) => {
    const metadata = (row.metadata ?? {}) as Record<string, unknown>;
    if (!resolveFeatureFlag({ experimental: metadata.experimental }, 'review_automation')) return [];
    return [
      {
        projectId: row.projectId,
        accountId: row.accountId,
        policy: reviewPolicyOfMetadata(metadata),
        lifecycleOn: resolveFeatureFlag({ experimental: metadata.experimental }, 'change_request_lifecycle'),
      },
    ];
  });
}

/** Open changes of one project, oldest first. `createdBefore` narrows to changes at least that old. */
async function openChanges(projectId: string, createdBefore?: Date): Promise<OpenChange[]> {
  return db
    .select({
      crId: changeRequests.crId,
      projectId: changeRequests.projectId,
      accountId: changeRequests.accountId,
      createdAt: changeRequests.createdAt,
      createdBy: changeRequests.createdBy,
      headCommitSha: changeRequests.headCommitSha,
      originSessionId: changeRequests.originSessionId,
      metadata: changeRequests.metadata,
    })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        createdBefore ? lte(changeRequests.createdAt, createdBefore) : undefined,
      ),
    )
    .orderBy(asc(changeRequests.createdAt))
    .limit(MAX_CHANGES_PER_PROJECT);
}

/** Merge top-level keys into an open change's metadata; `updated_at` stays. */
async function mergeOpenChangeMetadata(crId: string, patch: Record<string, unknown>): Promise<boolean> {
  const rows = await db
    .update(changeRequests)
    .set({ metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` })
    .where(and(eq(changeRequests.crId, crId), eq(changeRequests.status, 'open')))
    .returning({ crId: changeRequests.crId });
  return rows.length > 0;
}

/**
 * Record the head commits each change names now (`review_clock`). A head that
 * moved since the last look is activity: its time becomes the change's clock.
 * Updates `changes` in place.
 */
async function observeHeads(changes: OpenChange[], now: Date): Promise<void> {
  for (const change of changes) {
    const patch: Record<string, unknown> = {};
    const clock = nextReviewClock(change, now);
    if (clock) patch.review_clock = clock;
    // The first look: a change older than the flag starts its wait now.
    const firstSeen = firstSeenToStore(change, now);
    if (firstSeen) patch.review_first_seen_at = firstSeen;
    if (Object.keys(patch).length === 0) continue;
    if (await mergeOpenChangeMetadata(change.crId, patch)) {
      change.metadata = { ...(change.metadata ?? {}), ...patch };
    }
  }
}

/** The person who started each change's session; the change's author when it has no session. */
function starterOf(change: OpenChange, sessions: Map<string, SessionAccessRow>): string | null {
  const session = change.originSessionId ? sessions.get(change.originSessionId) : undefined;
  return session?.createdBy ?? change.createdBy ?? null;
}

/**
 * Of `userIds`, the people who may read `change` now: `project.gitops.read`,
 * and the author of the change or a person who may open its session (the
 * read rule of the change-request routes, without a request).
 */
async function readersOf(
  project: FlaggedProject,
  change: OpenChange,
  userIds: readonly string[],
  sessions: Map<string, SessionAccessRow>,
  gitopsReaders: Map<string, boolean>,
  /** `<user>:<session>` → may open it; one check per pair per pass. */
  sessionSight: Map<string, boolean>,
): Promise<string[]> {
  const unknown = userIds.filter((id) => !gitopsReaders.has(id));
  if (unknown.length > 0) {
    const allowed = new Set(await filterProjectRecipients(project.accountId, project.projectId, unknown, PROJECT_ACTIONS.PROJECT_GITOPS_READ));
    for (const id of unknown) gitopsReaders.set(id, allowed.has(id));
  }
  const session = change.originSessionId ? sessions.get(change.originSessionId) : undefined;
  const out: string[] = [];
  for (const userId of userIds) {
    if (!gitopsReaders.get(userId)) continue;
    if (userId === change.createdBy) {
      out.push(userId);
      continue;
    }
    if (!session) continue;
    const key = `${userId}:${session.sessionId}`;
    if (!sessionSight.has(key)) sessionSight.set(key, (await maySeeSessions(userId, [session])).has(session.sessionId));
    if (sessionSight.get(key)) out.push(userId);
  }
  return out;
}

/** The people who can merge in the project (`project.gitops.merge`). */
async function mergersOf(project: FlaggedProject): Promise<string[]> {
  const members = await db
    .select({ userId: accountMembers.userId })
    .from(accountMembers)
    .where(eq(accountMembers.accountId, project.accountId))
    .limit(MEMBER_SCAN_LIMIT);
  return filterProjectRecipients(project.accountId, project.projectId, members.map((m) => m.userId), PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
}

/**
 * Does the inbox accept the `review_waiting` kind? The `notifications_kind`
 * CHECK lists the kinds; a database without the migration refuses the row.
 * No constraint at all accepts every kind.
 */
export async function reviewWaitingKindAccepted(): Promise<boolean> {
  const rows = await db.execute<{ def: string }>(sql`
    select pg_get_constraintdef(c.oid) as def
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'kortix' and t.relname = 'notifications' and c.conname = 'notifications_kind'`);
  const list = Array.isArray(rows) ? rows : ((rows as { rows?: { def: string }[] }).rows ?? []);
  if (list.length === 0) return true;
  return list.some((row) => row.def.includes(`'${REVIEW_WAITING_KIND}'`));
}

export interface ReviewRemindersResult {
  projects: number;
  /** Changes whose stage this pass recorded. */
  staged: number;
  /** Inbox rows written. */
  notified: number;
  skipped?: 'outside_window' | 'kind_not_accepted';
}

/** One person's summary in one project: the changes they hear about, and whether one is new today. */
interface PersonSummary {
  waiting: number;
  lowReady: number;
  due: boolean;
}

/** The reminders of one project. Returns [changes staged, rows written]. */
async function remindProject(project: FlaggedProject, now: Date): Promise<[number, number]> {
  const changes = await openChanges(project.projectId);
  if (changes.length === 0) return [0, 0];
  await observeHeads(changes, now);
  const due = new Map<string, ReminderStage>();
  for (const change of changes) {
    const stage = dueStage(change, now);
    if (stage > 0) due.set(change.crId, stage as ReminderStage);
  }
  if (due.size === 0) return [0, 0];

  const waiting = changes.flatMap((change) => {
    const stage = waitingStage(change, now);
    return stage > 0 ? [{ change, stage }] : [];
  });
  const sessions = await loadSessionAccessRows(waiting.flatMap(({ change }) => (change.originSessionId ? [change.originSessionId] : [])));
  const mergers = waiting.some(({ stage }) => stage === 5) ? await mergersOf(project) : [];
  const gitopsReaders = new Map<string, boolean>();
  const sessionSight = new Map<string, boolean>();

  const people = new Map<string, PersonSummary>();
  for (const { change, stage } of waiting) {
    const candidates = stageRecipients(stage, starterOf(change, sessions), mergers);
    for (const userId of await readersOf(project, change, candidates, sessions, gitopsReaders, sessionSight)) {
      const summary = people.get(userId) ?? { waiting: 0, lowReady: 0, due: false };
      summary.waiting += 1;
      if (isLowRiskReady(change.metadata)) summary.lowReady += 1;
      // The person hears about this change today only when its new stage names them.
      if (due.has(change.crId) && stageRecipients(due.get(change.crId)!, starterOf(change, sessions), mergers).includes(userId)) summary.due = true;
      people.set(userId, summary);
    }
  }

  let notified = 0;
  for (const [userId, summary] of people) {
    if (!summary.due) continue;
    const { title, body } = reviewWaitingText(summary);
    const records = await deliver({
      kind: REVIEW_WAITING_KIND,
      accountId: project.accountId,
      projectId: project.projectId,
      title,
      body,
      recipients: [userId],
      dedupeKey: reviewWaitingDedupeKey(project.projectId, userId, now),
    });
    notified += records.filter((r) => r.notificationId).length;
  }

  // A stage is done once this pass handled it, told or not (nobody may read
  // the change, or the person already had today's reminder): the next pass
  // never sends it again for the same clock.
  let staged = 0;
  for (const change of changes) {
    const stage = due.get(change.crId);
    if (!stage) continue;
    const state: ReviewReminderState = { clock_at: lastActivityAt(change).toISOString(), stage, at: now.toISOString() };
    if (await mergeOpenChangeMetadata(change.crId, { review_reminders: state })) staged += 1;
  }
  return [staged, notified];
}

/** One reminder pass. Sends only on a working day inside the send hours (UTC). */
export async function runReviewRemindersTick(now = new Date()): Promise<ReviewRemindersResult> {
  const result: ReviewRemindersResult = { projects: 0, staged: 0, notified: 0 };
  if (!isReminderWindow(now)) return { ...result, skipped: 'outside_window' };
  const projects = (await flaggedProjects()).filter((project) => project.policy.reminders);
  if (projects.length === 0) return result;
  // A database without the `review_waiting` kind migration refuses the row:
  // skip the whole pass and stage nothing, so the reminders go out once it lands.
  if (!(await reviewWaitingKindAccepted())) {
    logger.warn('[review reminders] the notifications_kind CHECK does not list review_waiting; skipping until the migration is applied');
    return { ...result, skipped: 'kind_not_accepted' };
  }
  for (const project of projects) {
    try {
      const [staged, notified] = await remindProject(project, now);
      result.projects += 1;
      result.staged += staged;
      result.notified += notified;
    } catch (err) {
      logger.warn('[review reminders] project failed', { projectId: project.projectId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (result.staged || result.notified) logger.info('[review reminders] pass', { ...result });
  return result;
}

/** Sessions among `sessionIds` that run a turn now (a live turn on a running box). */
export async function busySessions(sessionIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(sessionIds)].filter(Boolean);
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ sessionId: sessionSandboxes.sessionId, status: sessionSandboxes.status, metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(inArray(sessionSandboxes.sessionId, ids));
  return new Set(
    rows.flatMap((row) =>
      RUNNING_SANDBOX_STATUSES.has(row.status) && storedSandboxTurns(row.metadata).length > 0 ? [row.sessionId] : [],
    ),
  );
}

export interface ReviewStaleDismissResult {
  projects: number;
  dismissed: number;
}

/** The dismissals of one project. */
async function dismissProject(project: FlaggedProject, now: Date): Promise<number> {
  const days = project.policy.stale_dismiss_days;
  if (days === null) return 0;
  // Activity is never older than `created_at`: a younger change cannot be stale.
  const changes = await openChanges(project.projectId, new Date(now.getTime() - days * 24 * 60 * 60 * 1000));
  if (changes.length === 0) return 0;
  await observeHeads(changes, now);
  const sessionIds = changes.flatMap((change) => (change.originSessionId ? [change.originSessionId] : []));
  const [busy, sessions] = await Promise.all([busySessions(sessionIds), loadSessionAccessRows(sessionIds)]);
  let dismissed = 0;
  for (const change of changes) {
    const busyNow = change.originSessionId ? busy.has(change.originSessionId) : false;
    const decision = staleDismissDecision(change, project.policy, now, busyNow, project.lifecycleOn);
    if (!decision.dismiss) continue;
    // `closed_by` names the person who started the change's session (the
    // change's author when it has none): the change is theirs. The rule that
    // acted is recorded in `metadata.auto_dismissed`.
    const closedAs = starterOf(change, sessions);
    if (!closedAs) continue;
    const marker: AutoDismissed = { at: now.toISOString(), after_days: decision.afterDays, by_rule: 'review_policy.stale_dismiss_days', closed_as: closedAs };
    // The close and the marker land in one statement: branch retention and the UI read the marker.
    const closed = await closeChangeRequest(change.crId, closedAs, { metadataPatch: { auto_dismissed: marker } });
    if (!closed.applied) continue;
    dismissed += 1;
    logger.info('[review dismiss] dismissed a waiting change', { projectId: project.projectId, crId: change.crId, afterDays: decision.afterDays });
  }
  return dismissed;
}

/** One dismiss pass over every project with the flag on. */
export async function runReviewStaleDismissTick(now = new Date()): Promise<ReviewStaleDismissResult> {
  const result: ReviewStaleDismissResult = { projects: 0, dismissed: 0 };
  for (const project of await flaggedProjects()) {
    if (project.policy.stale_dismiss_days === null) continue;
    try {
      result.dismissed += await dismissProject(project, now);
      result.projects += 1;
    } catch (err) {
      logger.warn('[review dismiss] project failed', { projectId: project.projectId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
