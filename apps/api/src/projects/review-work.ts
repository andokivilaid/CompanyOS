/** Revision-bound output reviews. The review row serialises decisions and the session queue is the outbox. */
import { createHash, randomUUID } from 'node:crypto';
import { z } from '@hono/zod-openapi';
import { artifacts, projectSessions, reviewItems, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { ArtifactKind } from '../artifacts/formats';
import { openedPath } from '../shared/config-folders';
import { db } from '../shared/db';
import { mayResolveApproval, type ApprovalCaller } from './lib/approval-authority';
import type { InsertReviewItemInput } from './review-items';
import { isAdaptedId } from './review-adapters';
import { runningSnoozes } from './review-snooze';
import { formatWorkVerdict } from './review-work-message';
import { drainSessionLifecycleQueue } from './session-lifecycle/drain';
import { buildContinueSessionCommandValues } from './session-lifecycle/enqueue-commands';

export type ReviewWorkRow = typeof reviewItems.$inferSelect;

const key = z.string().trim().min(1).max(128);
const revision = z.number().int().positive().max(100000);
export const reviewPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => openedPath(p) === p && !/[\\\x00-\x1f]/.test(p));
export const reviewFile = z.object({ path: reviewPath, ref: z.string().regex(/^[0-9a-f]{40}$/) }).strict();
/** An artifact by id. The server pins the version and names it (`resolveReviewFiles`). */
const reviewArtifact = z
  .object({ artifact_id: z.string().uuid(), version: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional() })
  .strict();
/** What a question shows above its options (`RuntimeQuestionFile`). */
export const questionFile = z.union([reviewFile, z.object({ artifact_id: z.string().uuid() }).strict()]);
export const QUESTION_FILES_MAX = 6;
const agentSlug = z.string().trim().min(1).max(64);
const submittedFile = z.union([reviewFile, reviewArtifact]);
export const workSubmission = z
  .object({
    key,
    next: z.string().trim().min(1).max(2000),
    files: z.array(submittedFile).min(1).max(12),
    reviewer_id: z.string().uuid().optional(),
    /** An agent that checks each version before the person decides. It never approves for them. */
    reviewer_agent: agentSlug.optional(),
    review_item_id: z.string().uuid().optional(),
    expected_revision: revision.optional(),
  })
  .strict()
  .refine(
    (w) =>
      !!w.review_item_id === !!w.expected_revision &&
      new Set(w.files.map((f) => ('artifact_id' in f ? `artifact ${f.artifact_id.toLowerCase()}` : f.path))).size === w.files.length,
  );

const coordinate = z.number().min(0).max(1);
export const workAnchor = z
  .object({
    path: reviewPath,
    ms: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
    location: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((a) => (a.x === undefined) === (a.y === undefined));

export const workAction = z
  .object({
    key,
    revision,
    verdict: z.enum(['approve', 'reject', 'changes', 'comment', 'ask', 'takeover', 'reassign', 'assign_agent', 'resend']),
    reviewer_id: z.string().uuid().optional(),
    /** `assign_agent`: the agent the reviewer hands the decision to. */
    reviewer_agent: agentSlug.optional(),
    feedback: z.string().trim().max(8000).optional(),
    anchor: workAnchor.optional(),
  })
  .strict()
  .refine((a) => (a.verdict === 'reassign') === !!a.reviewer_id)
  .refine((a) => (a.verdict === 'assign_agent') === !!a.reviewer_agent)
  .refine((a) => !['changes', 'comment', 'ask'].includes(a.verdict) || !!a.feedback);

/**
 * One thing under review, pinned. A repository file: `ref` is a full commit
 * id. An artifact (`artifact_id`): `ref` is its version id and `path` its
 * folder and entry, the same in every version.
 */
export interface ReviewWorkFile {
  path: string;
  ref: string;
  artifact_id?: string;
  /** The artifact's title when it was submitted. */
  title?: string;
  /** What the artifact is. Added when the review is read (`presentWorkTo`), never stored. */
  kind?: ArtifactKind;
}
export type Submission = z.infer<typeof workSubmission>;
type WorkAction = z.infer<typeof workAction>;
export type ReviewEvent = {
  id: string;
  revision: number;
  kind: Exclude<WorkAction['verdict'], 'resend'> | 'submitted' | 'escalate';
  at: string;
  actor_id: string;
  agent_id?: string;
  agent_name?: string;
  feedback?: string;
  anchor?: WorkAction['anchor'];
  delivery?: 'pending' | 'sent' | 'failed';
  files?: ReviewWorkFile[];
  next?: string;
  previous_reviewer_id?: string;
  reviewer_id?: string;
  /** `assign_agent`: the agent's name. */
  reviewer_agent?: string;
  request: string;
  fingerprint: string;
};
/**
 * The agent that looks before the person. `decides`: its approval is final,
 * because the reviewer handed it the decision. Without it (the author named the
 * agent) an approval is a note, and the person still decides.
 */
export interface ReviewAgent {
  id: string;
  name: string;
  decides: boolean;
}
export interface ReviewWork {
  revision: number;
  reviewer_id: string;
  agent_reviewer?: ReviewAgent;
  next: string;
  files: ReviewWorkFile[];
  events: ReviewEvent[];
}

export class WorkError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

function digest(...values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function replay(work: ReviewWork, request: string, fingerprint: string): boolean {
  const event = work.events.find((e) => e.request === request);
  if (event && event.fingerprint !== fingerprint) throw new WorkError(409, 'This request key was already used.');
  return !!event;
}

function append(work: ReviewWork, event: ReviewEvent): ReviewWork {
  const next = { ...work, events: [...work.events, event] };
  if (Buffer.byteLength(JSON.stringify(next)) > 512 * 1024 && ['comment', 'ask'].includes(event.kind)) {
    throw new WorkError(409, 'This discussion is full.');
  }
  return next;
}

export function humanReviewer(caller: ApprovalCaller): string | null {
  return mayResolveApproval({ ...caller, targetSessionCreatedBy: caller.callerUserId, targetSessionOrigin: 'user' })
    .allowed
    ? caller.callerUserId
    : null;
}

const HANDED_TO_PERSON: ReadonlySet<ReviewEvent['kind']> = new Set(['takeover', 'reassign', 'escalate']);

/** A person holds this review: somebody took it since an agent was last asked. */
export function heldByPerson(work: Pick<ReviewWork, 'events'>): boolean {
  const asked = work.events.map((event) => event.kind).lastIndexOf('assign_agent');
  return work.events.slice(asked + 1).some((event) => HANDED_TO_PERSON.has(event.kind));
}

/** A check answers only the request that started it: not once the review went to another agent or another person. */
const askedFor = (work: Pick<ReviewWork, 'events' | 'reviewer_id'>) =>
  `${work.reviewer_id}:${work.events.filter((event) => event.kind === 'assign_agent').length}`;

const commandKey = (id: string) => 'review-work:' + id;

/** Resolve receipts for a page with one indexed query. Never equate queue admission with delivery. */
export async function presentWork(
  items: {
    review_item_id?: string;
    metadata: Record<string, unknown>;
    status: string;
    kind: string;
    origin_session_id?: string | null;
    snooze?: { until: string | null } | null;
  }[],
  caller: ApprovalCaller,
  mayAct: boolean,
  promptable?: ReadonlySet<string>,
): Promise<void> {
  const pending: Pick<ReviewEvent, 'id' | 'delivery'>[] = [];
  const human = humanReviewer(caller);
  const native = items.filter((item) => item.review_item_id && !isAdaptedId(item.review_item_id));
  const snoozes = await runningSnoozes(native.map((item) => item.review_item_id!), human);
  for (const item of native) {
    const held = snoozes.get(item.review_item_id!);
    const work = item.metadata?.work as ReviewWork | undefined;
    if (!held || held.revision !== (work?.revision ?? 0) || (work && work.reviewer_id !== human)) continue;
    // A list row already waits (`statusForReviewer`); a read by id still says needs_you.
    if (item.status !== 'needs_you' && item.status !== 'waiting') continue;
    item.status = 'waiting';
    item.snooze = { until: held.until?.toISOString() ?? null };
  }
  for (const item of items) {
    if (item.kind !== 'output' || !item.metadata?.work) continue;
    const work = item.metadata.work as ReviewWork;
    const open =
      item.status === 'needs_you' ||
      (item.status === 'waiting' && !work.events.some((e) => e.revision === work.revision && e.kind === 'changes'));
    const mine = human === work.reviewer_id;
    const events = work.events.map(({ request, fingerprint, ...event }) => event);
    item.metadata = {
      ...item.metadata,
      work: {
        ...work,
        events,
        can_act: mayAct && open && mine,
        can_takeover: mayAct && open && !mine && !!human && caller.isManager && !!promptable?.has(item.origin_session_id ?? ''),
      },
    };
    if (open && !mine) item.status = 'waiting';
    for (const event of events) if (event.delivery === 'pending') pending.push(event);
  }
  if (!pending.length) return;
  const commands = await db
    .select({ key: sessionLifecycleCommands.idempotencyKey, status: sessionLifecycleCommands.status })
    .from(sessionLifecycleCommands)
    .where(
      inArray(
        sessionLifecycleCommands.idempotencyKey,
        pending.map((e) => commandKey(e.id)),
      ),
    );
  const statuses = new Map(commands.map((c) => [c.key, c.status]));
  for (const event of pending) {
    const state = statuses.get(commandKey(event.id));
    if (state === 'succeeded') event.delivery = 'sent';
    else if (state !== 'queued' && state !== 'running') event.delivery = 'failed';
  }
}

type Submit = InsertReviewItemInput & {
  originSessionId: string;
  reviewerId: string;
  /** As sent: a retry is recognised by it, whatever version the server pins the second time. */
  work: Submission;
  /** `work.files`, pinned (`resolveReviewFiles`). */
  files: ReviewWorkFile[];
  /** Artifacts the reviewer gets a view share on (`artifactShares`). */
  shareArtifactIds?: string[];
  /** `work.reviewer_agent`, checked. A new version keeps the agent of the one before it. */
  agentReviewer?: ReviewAgent;
  /** Refuse a second review of files this session still has in review. */
  oneReviewPerWork?: boolean;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A view share for the reviewer, never an edit one. Only a private artifact names its people. */
async function shareWithReviewer(tx: Tx, projectId: string, artifactIds: readonly string[], reviewerId: string) {
  if (!artifactIds.length) return;
  await tx
    .update(artifacts)
    .set({ sharedWithUserIds: sql`array_append(${artifacts.sharedWithUserIds}, ${reviewerId}::uuid)` })
    .where(
      and(
        eq(artifacts.projectId, projectId),
        inArray(artifacts.artifactId, [...artifactIds]),
        eq(artifacts.visibility, 'private'),
        sql`not (${reviewerId}::uuid = any(${artifacts.sharedWithUserIds}))`,
      ),
    );
}

/**
 * An artifact the session made for this review stays out of the Artifacts
 * lists (`purpose`), unless a person pinned it or filed it in a folder. Only
 * its first submission sets it: "Keep in Artifacts" holds for later versions.
 * Runs before the review row is written.
 */
async function markMadeForReview(tx: Tx, projectId: string, sessionId: string, files: readonly ReviewWorkFile[]) {
  for (const { artifact_id: artifactId } of files) {
    if (!artifactId) continue;
    const [submitted] = await tx
      .select({ id: reviewItems.reviewItemId })
      .from(reviewItems)
      .where(
        and(
          eq(reviewItems.projectId, projectId),
          eq(reviewItems.originSessionId, sessionId),
          sql`${reviewItems.metadata} -> 'work' -> 'events' @> ${JSON.stringify([{ files: [{ artifact_id: artifactId }] }])}::jsonb`,
        ),
      )
      .limit(1);
    if (submitted) continue;
    await tx
      .update(artifacts)
      .set({ purpose: 'review' })
      .where(
        and(
          eq(artifacts.projectId, projectId),
          eq(artifacts.artifactId, artifactId),
          eq(artifacts.createdBySessionId, sessionId),
          isNull(artifacts.galleryFolderId),
          sql`cardinality(${artifacts.pinnedByUserIds}) = 0`,
        ),
      );
  }
}

/** What a review is about, whatever the version: its artifacts and paths. */
const workKey = (files: readonly ReviewWorkFile[]) => JSON.stringify(files.map((file) => file.artifact_id ?? file.path).sort());

export async function submitWork(input: Submit): Promise<{ row: ReviewWorkRow; created: boolean }> {
  const { projectId, originSessionId, createdBy, reviewerId, work, files, title, summary, risk, agent, accountId } = input;
  const request = digest('submit', projectId, originSessionId, work.key);
  const fingerprint = digest(createdBy, work, title, summary, risk);
  return db.transaction(async (tx) => {
    // Serialise the key before the first insert, when there is no review row to lock yet.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${request}, 0))`);
    const [existing] = await tx
      .select()
      .from(reviewItems)
      .where(
        and(
          eq(reviewItems.projectId, projectId),
          eq(reviewItems.originSessionId, originSessionId),
          sql`${reviewItems.metadata} -> 'work' -> 'events' @> ${JSON.stringify([{ request }])}::jsonb`,
        ),
      )
      .limit(1);
    if (existing) {
      replay(existing.metadata!.work as ReviewWork, request, fingerprint);
      return { row: existing, created: false };
    }
    if (input.oneReviewPerWork && !work.review_item_id) {
      // One review per piece of work: the same files still open here are a new version of that review, not a second one.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest('submit', projectId, originSessionId)}, 0))`);
      const openRows = await tx
        .select()
        .from(reviewItems)
        .where(
          and(
            eq(reviewItems.projectId, projectId),
            eq(reviewItems.originSessionId, originSessionId),
            eq(reviewItems.kind, 'output'),
            inArray(reviewItems.status, ['needs_you', 'waiting']),
          ),
        );
      const same = openRows.find((row) => row.metadata?.work && workKey((row.metadata.work as ReviewWork).files) === workKey(files));
      if (same) {
        const { revision } = same.metadata!.work as ReviewWork;
        throw new WorkError(
          409,
          `This work is already in review. Send a new version of it: add "review_item_id": "${same.reviewItemId}" and "expected_revision": ${revision} to work, with a fresh key.`,
        );
      }
    }
    const now = new Date();
    let previous: ReviewWork | undefined;
    if (work.review_item_id) {
      const [row] = await tx
        .select()
        .from(reviewItems)
        .where(
          and(
            eq(reviewItems.projectId, projectId),
            eq(reviewItems.originSessionId, originSessionId),
            eq(reviewItems.reviewItemId, work.review_item_id),
            eq(reviewItems.createdBy, createdBy),
          ),
        )
        .for('update');
      if (!row?.metadata?.work) throw new WorkError(404, 'Review not found.');
      previous = row.metadata.work as ReviewWork;
      // Sent back with a verdict, or asked for in the chat while it still waits: both take the next version.
      if (
        (row.status !== 'waiting' && row.status !== 'needs_you') ||
        previous.revision !== work.expected_revision ||
        (work.reviewer_id && work.reviewer_id !== previous.reviewer_id)
      ) {
        throw new WorkError(409, 'This review is already decided, or it has a newer version. Read it again with `kortix review show`.');
      }
    }
    const revision = (previous?.revision ?? 0) + 1;
    const { next } = work;
    // Once a person took the review over, the next version is theirs: no agent is said to check it.
    const agentReviewer = previous && heldByPerson(previous) ? undefined : (input.agentReviewer ?? previous?.agent_reviewer);
    const updated = append(
      {
        revision,
        files,
        next,
        reviewer_id: previous?.reviewer_id ?? reviewerId,
        ...(agentReviewer && { agent_reviewer: agentReviewer }),
        events: previous?.events ?? [],
      },
      {
        id: randomUUID(),
        revision,
        kind: 'submitted',
        at: now.toISOString(),
        actor_id: createdBy,
        agent_name: agent,
        files,
        next,
        request,
        fingerprint,
      },
    );
    await markMadeForReview(tx, projectId, originSessionId, files);
    await shareWithReviewer(tx, projectId, input.shareArtifactIds ?? [], updated.reviewer_id);
    const values = {
      title,
      summary,
      risk,
      agent,
      status: 'needs_you' as const,
      metadata: { work: updated },
      actedBy: null,
      actedAt: null,
      feedback: null,
      // A new version waits from now: it comes back to the top and shows its own age. The events keep the older times.
      createdAt: now,
      updatedAt: now,
    };
    const [row] = work.review_item_id
      ? await tx.update(reviewItems).set(values).where(eq(reviewItems.reviewItemId, work.review_item_id)).returning()
      : await tx
          .insert(reviewItems)
          .values({ ...values, kind: 'output', projectId, accountId, originSessionId, createdBy })
          .returning();
    return { row, created: true };
  });
}

type ActionRequest = {
  row: ReviewWorkRow;
  actorId: string;
  input: (WorkAction & { verdict: Exclude<WorkAction['verdict'], 'resend'> }) | { key: string; revision: number; verdict: 'escalate'; feedback?: string; anchor?: never };
  canTakeOver: boolean;
  eligibleReviewerId?: string;
  /** `assign_agent`: the agent the input names, checked for this person. */
  eligibleAgent?: Omit<ReviewAgent, 'decides'> | null;
  skipRejectionDelivery?: boolean;
  /** Artifacts the person a handoff names gets a view share on. */
  shareArtifactIds?: string[];
  agentId?: string;
  agentName?: string;
};

export const SESSION_GONE = 'The session behind this review was deleted. You can approve or reject it.';

/** Whether the session that submitted the output still takes a message. `for share`: a delete waits for the decision. */
async function originLive(tx: Tx, projectId: string, sessionId: string | null): Promise<boolean> {
  if (!sessionId) return false;
  const [origin] = await tx
    .select({ status: projectSessions.status, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .for('share');
  const { sessionIsTombstoned } = await import('./lib/session-visibility');
  return !!origin && !sessionIsTombstoned(origin);
}

/** Send the latest answer to the agent again, after its delivery failed. The answer itself does not change. */
export async function resendAnswer(row: ReviewWorkRow, actorId: string, revision: number): Promise<ReviewWorkRow> {
  const work = row.metadata?.work as ReviewWork;
  const answer = work.events.filter((event) => event.delivery).at(-1);
  if (actorId !== work.reviewer_id) throw new WorkError(403, 'Only the reviewer can send this again.');
  if (!answer || answer.revision !== revision || work.revision !== revision) throw new WorkError(409, 'This version is no longer open. Refresh Review.');
  const key = commandKey(answer.id);
  const now = new Date();
  // Only a delivery that ended without success: one that still runs, or arrived, is never sent twice.
  const [sent] = await db
    .update(sessionLifecycleCommands)
    .set({ status: 'queued', attempts: 0, availableAt: now, lockedBy: null, lockedUntil: null, lastError: null, result: {}, updatedAt: now })
    .where(and(eq(sessionLifecycleCommands.idempotencyKey, key), inArray(sessionLifecycleCommands.status, ['failed', 'dead_lettered'])))
    .returning({ id: sessionLifecycleCommands.commandId });
  if (!sent) throw new WorkError(409, 'There is nothing to send again.');
  void drainSessionLifecycleQueue({ idempotencyKey: key, burst: false }).catch(() => undefined);
  return row;
}

export async function actOnWork({
  row,
  actorId,
  input,
  canTakeOver,
  eligibleReviewerId,
  eligibleAgent,
  skipRejectionDelivery,
  shareArtifactIds,
  agentId,
  agentName,
}: ActionRequest): Promise<ReviewWorkRow> {
  const { verdict, revision, feedback, anchor } = input;
  const request = digest('act', row.reviewItemId, actorId, agentId, input.key);
  const target = verdict === 'reassign' ? input.reviewer_id : undefined;
  const askedAgent = verdict === 'assign_agent' ? input.reviewer_agent : undefined;
  const fingerprint = target || askedAgent ? digest(revision, verdict, feedback, anchor, target ?? askedAgent) : digest(revision, verdict, feedback, anchor);
  let queued: string | undefined;
  const acted = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(reviewItems)
      .where(and(eq(reviewItems.projectId, row.projectId), eq(reviewItems.reviewItemId, row.reviewItemId)))
      .for('update');
    if (!current?.metadata?.work) throw new WorkError(404, 'Review not found.');
    const work = current.metadata.work as ReviewWork;
    if (work.revision !== (row.metadata?.work as ReviewWork).revision) {
      throw new WorkError(409, 'This version is no longer open. Refresh Review.');
    }
    if (replay(work, request, fingerprint)) return current;
    if (current.status !== 'needs_you' || revision !== work.revision) {
      throw new WorkError(409, 'This version is no longer open. Refresh Review.');
    }
    // The author's own reply is not a check: it stands whoever reviews.
    if (agentId && agentId !== current.agent && askedFor(work) !== askedFor(row.metadata!.work as ReviewWork)) {
      throw new WorkError(409, 'This review was given to somebody else.');
    }
    if (agentId && verdict !== 'comment' && heldByPerson(work)) {
      throw new WorkError(409, 'A person is handling this review.');
    }
    if (verdict === 'reassign') {
      if (agentId || actorId !== work.reviewer_id || !target || target === actorId || eligibleReviewerId !== target)
        throw new WorkError(403, 'Choose an eligible reviewer.');
    } else if (verdict === 'assign_agent') {
      if (agentId || actorId !== work.reviewer_id || !eligibleAgent || eligibleAgent.id !== askedAgent)
        throw new WorkError(403, 'Choose another agent. It must be on in this workspace, and not the one that made this.');
    } else if (verdict === 'takeover') {
      if (!canTakeOver || agentId || actorId === work.reviewer_id)
        throw new WorkError(403, 'You cannot take over this review.');
    } else if (!agentId && (actorId !== work.reviewer_id || verdict === 'escalate')) {
      throw new WorkError(403, 'You cannot act on this review.');
    }
    if (anchor && !work.files.some((f) => f.path === anchor.path))
      throw new WorkError(400, 'Choose a file in this version.');
    const now = new Date();
    const decision = verdict === 'approve' || verdict === 'reject' || verdict === 'changes';
    const blocked = verdict === 'reject' && skipRejectionDelivery;
    const answers = !blocked && (decision || verdict === 'ask');
    // With its session gone nobody receives the answer: a decision still closes the output, a request cannot.
    const live = !answers || (await originLive(tx, current.projectId, current.originSessionId));
    if (!live && (verdict === 'changes' || verdict === 'ask')) throw new WorkError(409, SESSION_GONE);
    const notify = answers && live;
    const event: ReviewEvent = {
      id: randomUUID(),
      revision,
      kind: verdict,
      at: now.toISOString(),
      actor_id: actorId,
      ...(agentId && { agent_id: agentId, agent_name: agentName }),
      feedback,
      anchor,
      request,
      fingerprint,
      ...(verdict === 'takeover' && { previous_reviewer_id: work.reviewer_id }),
      ...(target && { previous_reviewer_id: work.reviewer_id, reviewer_id: target }),
      ...(eligibleAgent && askedAgent && { reviewer_agent: eligibleAgent.name }),
      ...(notify && { delivery: 'pending' as const }),
      ...(blocked && { delivery: 'failed' as const }),
    };
    const updated = append(work, event);
    if (target) updated.reviewer_id = target;
    if (verdict === 'takeover') updated.reviewer_id = actorId;
    if (eligibleAgent && askedAgent) updated.agent_reviewer = { ...eligibleAgent, decides: true };
    // The agent is done, or a person answered: the next look is a person's. Its own request for changes keeps it for the next version.
    else if (agentId ? agentId === work.agent_reviewer?.id && verdict !== 'changes' : verdict !== 'comment' && verdict !== 'ask')
      delete updated.agent_reviewer;
    if (target) {
      await shareWithReviewer(tx, current.projectId, shareArtifactIds ?? [], updated.reviewer_id);
    }
    if (notify && current.originSessionId) {
      const author = current.agent || 'author';
      const comments = work.events
        // Every note since the last request for changes: a version can be replaced before anyone decides it.
        .slice(work.events.map((e) => e.kind).lastIndexOf('changes') + 1)
        // The author's own answers are not notes to it.
        .filter((e) => e.kind === 'comment' && e.agent_id !== author)
        .map((e) => ({ feedback: e.feedback, anchor: e.anchor, by: e.agent_name, ...(e.revision !== revision && { revision: e.revision }) }));
      const text = formatWorkVerdict({
        reviewItemId: current.reviewItemId,
        title: current.title,
        revision,
        verdict: verdict as 'approve' | 'reject' | 'changes' | 'ask',
        feedback,
        anchor,
        files: work.files,
        comments,
        by: agentName,
        eventId: event.id,
      });
      await tx.insert(sessionLifecycleCommands).values(
        buildContinueSessionCommandValues({
          projectId: current.projectId,
          accountId: current.accountId,
          sessionId: current.originSessionId,
          actorUserId: actorId,
          source: 'ui',
          checkSenderAgent: true,
          directFollowUp: true,
          text,
          idempotencyKey: commandKey(event.id),
        }),
      );
      queued = commandKey(event.id);
    }
    const [result] = await tx
      .update(reviewItems)
      .set({
        metadata: { ...current.metadata, work: updated },
        updatedAt: now,
        ...(decision && {
          status:
            verdict === 'changes'
              ? ('waiting' as const)
              : verdict === 'approve'
                ? ('approved' as const)
                : ('rejected' as const),
          actedBy: actorId,
          actedAt: now,
          feedback: feedback ?? null,
        }),
      })
      .where(eq(reviewItems.reviewItemId, current.reviewItemId))
      .returning();
    return result;
  });
  // After the commit: the row is durable, so a failed kick only waits for the worker.
  if (queued) void drainSessionLifecycleQueue({ idempotencyKey: queued, burst: false }).catch(() => undefined);
  return acted;
}
