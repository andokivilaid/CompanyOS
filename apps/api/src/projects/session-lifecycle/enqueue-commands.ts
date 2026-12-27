import { projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '../../shared/db';
import { SessionAgentMoved, SWITCH_IN_PROGRESS, withSessionAgent, type SessionAgentTx } from '../lib/session-agent-lock';
import { LIFECYCLE_CLAIM_LOCK_MS } from './command-lease';
import type { CreateSessionCommand, QueuedCreateSessionPayload, SessionInvocationSource, SessionLifecycleResult } from './types';
import type { PromptOverridesWire, PromptPartWire, QueuedContinueSessionPayload } from './prompt-payload';
type SessionLifecycleCommandRow = typeof sessionLifecycleCommands.$inferSelect;

function createSessionCommandPayload(command: CreateSessionCommand): QueuedCreateSessionPayload {
  return {
    body: command.body,
    requestingPrincipalType: command.requestingPrincipalType,
    metadata: command.metadata,
    extraEnvVars: command.extraEnvVars,
    visibility: command.visibility,
    mayManageSystemConnections: command.mayManageSystemConnections,
    postCreate: command.postCreate,
    authType: command.authType,
    apiKeyType: command.apiKeyType,
    inSession: command.inSession,
    callerSessionId: command.callerSessionId,
    parentActor: command.parentActor,
    analyticsSource: command.analyticsSource,
    botChatId: command.botChatId,
    botTaskId: command.botTaskId,
    agentChatThreadRootId: command.agentChatThreadRootId,
  };
}

/**
 * Enqueue a durable "deliver this follow-up into the session" command —
 * drained by the 1 s lifecycle worker on every replica (and by targeted kicks),
 * retried with backoff, dead-lettered after 5 attempts. Survives the enqueueing pod dying, unlike a detached
 * promise. `availableAt` in the future = a scheduled grace window.
 */
export interface EnqueueContinueSessionCommandInput {
  source: SessionInvocationSource;
  projectId: string;
  accountId: string;
  sessionId: string;
  actorUserId: string | null;
  text: string;
  executionId?: string | null;
  triggerSlug?: string | null;
  capacityRouting?: { intendedModel: string; model: string; reason: string };
  availableAt?: Date;
  /** Dedupe key — a repeat enqueue (double-resolve race) is a no-op. */
  idempotencyKey?: string | null;
  // ── Prompt-inbox fields; see QueuedContinueSessionPayload. ──
  clientMessageId?: string;
  wireMessageId?: string;
  /** The producer already knows its wire id is stale — see
   *  `QueuedContinueSessionPayload.remintOnDelivery`. */
  remintOnDelivery?: boolean;
  /** The sender tab's clock at Enter — the SEND order across surfaces whose
   *  POSTs race (boot shell vs chat during the crossfade). */
  clientSentAtMs?: number;
  placement?: 'transcript' | 'composer';
  /** See `QueuedContinueSessionPayload.delivery`. Pass the derived `placement` with it. */
  delivery?: QueuedContinueSessionPayload['delivery'];
  /** Enqueue HELD — see `enqueueReleasingHold`. Pass `availableAt` with it. */
  held?: boolean;
  parts?: PromptPartWire[];
  overrides?: PromptOverridesWire;
  /** `actorUserId` is the person who sent this prompt — see
   *  `QueuedContinueSessionPayload.bindTurnIdentity`. */
  bindTurnIdentity?: boolean;
  /** See `QueuedContinueSessionPayload.checkSenderAgent`. */
  checkSenderAgent?: boolean;
  authorSessionId?: string | null;
  noReply?: boolean;
  directFollowUp?: boolean;
  /** See `QueuedContinueSessionPayload.resumesTurn`. */
  resumesTurn?: string;
  /** See `QueuedContinueSessionPayload.bootClaimUntil`. The row is due then too. */
  bootClaimUntil?: Date;
  /**
   * The saved agent the sender was checked for. The prompt is accepted only
   * while the session names it and no switch is running, else this throws
   * `SessionAgentMoved` and queues nothing. Never written to the row.
   */
  runsAgent?: string;
}

/** Build one durable callback row. Exported for transaction-bound outbox writes. */
export function buildContinueSessionCommandValues(input: EnqueueContinueSessionCommandInput) {
  const now = new Date();
  const payload: QueuedContinueSessionPayload = {
    text: input.text,
    executionId: input.executionId ?? null,
    triggerSlug: input.triggerSlug ?? null,
    ...(input.capacityRouting ? { capacityRouting: input.capacityRouting } : {}),
    // Omitted rather than nulled: absence is what tells every reader "this row
    // predates the inbox / did not come from it", and a null would read as
    // "came from the inbox with no id", which is a different thing.
    ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
    ...(input.wireMessageId ? { wireMessageId: input.wireMessageId } : {}),
    ...(input.remintOnDelivery ? { remintOnDelivery: true } : {}),
    ...(typeof input.clientSentAtMs === 'number' ? { clientSentAtMs: input.clientSentAtMs } : {}),
    ...(input.parts ? { parts: input.parts } : {}),
    ...(input.placement ? { placement: input.placement } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
    ...(input.overrides ? { overrides: input.overrides } : {}),
    ...(input.bindTurnIdentity ? { bindTurnIdentity: true } : {}),
    ...(input.checkSenderAgent ? { checkSenderAgent: true } : {}),
    ...(input.authorSessionId ? { authorSessionId: input.authorSessionId } : {}),
    ...(input.noReply ? { noReply: true } : {}),
    ...(input.directFollowUp ? { directFollowUp: true } : {}),
    ...(input.resumesTurn ? { resumesTurn: input.resumesTurn } : {}),
    ...(input.bootClaimUntil ? { bootClaimUntil: input.bootClaimUntil.toISOString() } : {}),
  };
  return {
    commandType: 'continue_session',
    source: input.source,
    status: 'queued' as const,
    projectId: input.projectId,
    accountId: input.accountId,
    actorUserId: input.actorUserId,
    sessionId: input.sessionId,
    idempotencyKey: input.idempotencyKey ?? null,
    payload: payload as unknown as Record<string, unknown>,
    result: { ...(input.held ? { held: true } : {}), ...(input.capacityRouting ? { trigger_capacity_routing: input.capacityRouting } : {}) },
    availableAt: input.bootClaimUntil ?? input.availableAt ?? now,
    updatedAt: now,
  };
}

/** The row this enqueue names — inserted now, or the one the idempotency key
 *  already points at. The inbox answers `POST /prompts` out of it, which is why
 *  the enqueue no longer returns void. */
export interface EnqueuedContinueSessionCommand {
  row: SessionLifecycleCommandRow;
  /** The key already existed: this call inserted nothing. */
  deduped: boolean;
}

const hasAttachments = (input: EnqueueContinueSessionCommandInput) => input.parts?.some((part) => part.attachment_id) ?? false;

/** The row this idempotency key already names, if any. */
async function continueCommandByKey(writer: Pick<typeof db, 'select'>, key: string | null | undefined): Promise<SessionLifecycleCommandRow | undefined> {
  if (!key) return undefined;
  const [existing] = await writer.select().from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.idempotencyKey, key)).limit(1);
  return existing;
}

async function insertContinueCommand(input: EnqueueContinueSessionCommandInput, tx?: SessionAgentTx): Promise<EnqueuedContinueSessionCommand> {
  const writer = tx ?? db;
  const attached = hasAttachments(input);
  const [row] = await writer.insert(sessionLifecycleCommands).values(buildContinueSessionCommandValues(input))
    .onConflictDoNothing({ target: sessionLifecycleCommands.idempotencyKey }).returning();
  if (row) {
    if (tx && attached) {
      const { bindPromptAttachments } = await import('../prompt-attachments');
      await bindPromptAttachments(tx, row);
    }
    return { row, deduped: false };
  }
  const existing = await continueCommandByKey(writer, input.idempotencyKey);
  if (!existing) throw new Error(`continue_session ${input.idempotencyKey} conflicted but could not be loaded`);
  if (attached && (existing.projectId !== input.projectId || existing.accountId !== input.accountId || existing.actorUserId !== input.actorUserId)) {
    throw new Error('Prompt idempotency conflict');
  }
  return { row: existing, deduped: true };
}

export async function enqueueContinueSessionCommand(
  input: EnqueueContinueSessionCommandInput,
): Promise<EnqueuedContinueSessionCommand> {
  const { runsAgent } = input;
  if (runsAgent !== undefined) {
    return withSessionAgent(input.sessionId, 'key share', async (tx, session) => {
      if (session.switching || session.agentName !== runsAgent) {
        // A retry gets the acceptance it already has, whatever the session runs now.
        const row = await continueCommandByKey(tx, input.idempotencyKey);
        if (row) return { row, deduped: true };
        if (session.switching) return SWITCH_IN_PROGRESS;
        throw new SessionAgentMoved(session.agentName);
      }
      return insertContinueCommand(input, tx);
    });
  }
  // Handle-bearing prompts atomically commit both the queue row and the storage references.
  if (hasAttachments(input)) return db.transaction((tx) => insertContinueCommand(input, tx));
  return insertContinueCommand(input);
}

/**
 * The row a create claim inserts. An inline create is claimed `running` by
 * THIS process, so it carries the same lock a drained row does: without one,
 * `locked_until` stays NULL, the reclaim arm (`locked_until <= now - grace`)
 * never matches it, and a pod that dies mid-create leaves the idempotency key
 * answering `pending` for ever.
 */
function buildCreateSessionCommandValues(
  command: CreateSessionCommand,
  opts: { initialStatus: 'queued' | 'running'; reason?: string | null },
  now: Date,
) {
  const inlineLock =
    opts.initialStatus === 'running'
      ? {
          // Unique per claim: the lock owner is the lease's fencing token.
          lockedBy: `session-lifecycle-inline:${process.pid}:${randomUUID()}`,
          lockedUntil: new Date(now.getTime() + LIFECYCLE_CLAIM_LOCK_MS),
        }
      : {};
  return {
    commandType: 'create_session',
    source: command.source,
    status: opts.initialStatus,
    ...inlineLock,
    projectId: command.project.projectId,
    accountId: command.project.accountId,
    actorUserId: command.userId,
    idempotencyKey: command.idempotencyKey ?? null,
    payload: createSessionCommandPayload(command) as unknown as Record<string, unknown>,
    result: opts.reason ? { reason: opts.reason } : {},
    availableAt: now,
    updatedAt: now,
  };
}

export async function claimCreateSessionCommand(
  command: CreateSessionCommand,
  opts: { initialStatus: 'queued' | 'running'; reason?: string | null },
): Promise<{ row: SessionLifecycleCommandRow; existing: boolean }> {
  const values = buildCreateSessionCommandValues(command, opts, new Date());

  if (!command.idempotencyKey) {
    const pending = command.body.pending_prompt as { parts?: PromptPartWire[] } | undefined;
    if (pending?.parts?.some((part) => part.attachment_id)) {
      return db.transaction(async (tx) => {
        const [row] = await tx.insert(sessionLifecycleCommands).values(values).returning();
        const { bindPromptAttachments } = await import('../prompt-attachments');
        await bindPromptAttachments(tx, row);
        return { row, existing: false };
      });
    }
    const [row] = await db.insert(sessionLifecycleCommands).values(values).returning();
    return { row, existing: false };
  }

  const pending = command.body.pending_prompt as { parts?: PromptPartWire[] } | undefined;
  if (pending?.parts?.some((part) => part.attachment_id)) {
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(sessionLifecycleCommands).values(values)
        .onConflictDoNothing({ target: sessionLifecycleCommands.idempotencyKey }).returning();
      if (row) {
        const { bindPromptAttachments } = await import('../prompt-attachments');
        await bindPromptAttachments(tx, row);
        return { row, existing: false };
      }
      const [existing] = await tx.select().from(sessionLifecycleCommands)
        .where(eq(sessionLifecycleCommands.idempotencyKey, command.idempotencyKey!)).limit(1);
      if (!existing) throw new Error('Create command idempotency conflict');
      return existingCreateReplay(existing, tx, command);
    });
  }

  const inserted = await db
    .insert(sessionLifecycleCommands)
    .values(values)
    .onConflictDoNothing({ target: sessionLifecycleCommands.idempotencyKey })
    .returning();

  if (inserted[0]) return { row: inserted[0], existing: false };

  const [existing] = await db
    .select()
    .from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.idempotencyKey, command.idempotencyKey))
    .limit(1);

  if (!existing) {
    throw new Error(`Idempotent command ${command.idempotencyKey} conflicted but could not be loaded`);
  }
  return existingCreateReplay(existing, db, command);
}

/**
 * A keyed create that failed inline (dead-lettered) with NO session made is
 * retryable under the SAME idempotency key (KRTX-6019). The capacity queue
 * reuses one key across attempts, so a retry after a 503 must run the create
 * again, not replay the dead row as a 500 for ever. Only a row holding no
 * session is reclaimed; a post-create failure has its session and replays it.
 */
async function existingCreateReplay(
  row: SessionLifecycleCommandRow,
  writer: Pick<typeof db, 'update'>,
  command: CreateSessionCommand,
): Promise<{ row: SessionLifecycleCommandRow; existing: boolean }> {
  const reclaimed = await reclaimFailedCreateCommand(row, writer, command);
  return reclaimed ? { row: reclaimed, existing: false } : { row, existing: true };
}

async function reclaimFailedCreateCommand(
  row: SessionLifecycleCommandRow,
  writer: Pick<typeof db, 'update'>,
  command: CreateSessionCommand,
): Promise<SessionLifecycleCommandRow | null> {
  if (row.sessionId || (row.status !== 'failed' && row.status !== 'dead_lettered')) return null;
  // Only the caller's own command may be re-run: a colliding key from another
  // account or project must replay through the cross-account guard, never be
  // reclaimed and rewritten with the caller's session.
  if (row.accountId !== command.project.accountId || row.projectId !== command.project.projectId) return null;
  const result = (row.result ?? {}) as Record<string, unknown>;
  if (typeof result.session_id === 'string' || typeof result.sessionId === 'string') return null;
  const now = new Date();
  const [reclaimed] = await writer
    .update(sessionLifecycleCommands)
    .set({
      status: 'running',
      lockedBy: `session-lifecycle-inline:${process.pid}:${randomUUID()}`,
      lockedUntil: new Date(now.getTime() + LIFECYCLE_CLAIM_LOCK_MS),
      lastError: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(sessionLifecycleCommands.commandId, row.commandId),
        eq(sessionLifecycleCommands.idempotencyKey, row.idempotencyKey!),
        eq(sessionLifecycleCommands.accountId, command.project.accountId),
        eq(sessionLifecycleCommands.projectId, command.project.projectId),
        isNull(sessionLifecycleCommands.sessionId),
        inArray(sessionLifecycleCommands.status, ['failed', 'dead_lettered']),
      ),
    )
    .returning();
  return reclaimed ?? null;
}

export function resultFromExistingCommand(row: SessionLifecycleCommandRow): SessionLifecycleResult {
  const result = (row.result ?? {}) as Record<string, unknown>;
  const sessionId =
    row.sessionId ??
    (typeof result.session_id === 'string' ? result.session_id : null) ??
    (typeof result.sessionId === 'string' ? result.sessionId : null);
  const reason = typeof result.reason === 'string' ? result.reason : undefined;
  const error =
    typeof row.lastError === 'string'
      ? { status: 500 as const, body: { error: row.lastError } }
      : undefined;

  if (row.status === 'succeeded') {
    return {
      status: 'deduped',
      commandId: row.commandId,
      sessionId: sessionId ?? undefined,
      deduped: true,
      reason,
    };
  }
  if (row.status === 'queued') {
    return {
      status: 'queued',
      commandId: row.commandId,
      sessionId: sessionId ?? undefined,
      deduped: true,
      retryable: true,
      reason,
    };
  }
  if (row.status === 'running') {
    return {
      status: 'pending',
      commandId: row.commandId,
      sessionId: sessionId ?? undefined,
      deduped: true,
      retryable: true,
      reason,
    };
  }
  return {
    status: 'failed',
    commandId: row.commandId,
    sessionId: sessionId ?? undefined,
    deduped: true,
    retryable: false,
    reason,
    error,
  };
}
