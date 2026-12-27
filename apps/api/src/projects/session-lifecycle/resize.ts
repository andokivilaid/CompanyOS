/**
 * Resize a session's computer (`POST .../sessions/:sessionId/resize`).
 *
 * A running Platinum template box changes CPU and memory only while it is
 * stopped. So a resize of a box is a restart:
 *
 *   1. the route persists the new size (`session_sandboxes.metadata.size`, and
 *      `project_sessions.metadata.size` for a box that replaces this one) and
 *      answers `202`;
 *   2. detached, ~2 s later (the request can come from inside the box): the
 *      Kortix stop (`stopSession`: the turn, the inbox hold, the compute window
 *      and the row close as for a Stop button);
 *   3. `provider.resize`: Platinum boots the stopped box at once at the new
 *      size, cold; /workspace and volumes stay, processes do not;
 *   4. the Kortix open (`startSession`): readiness, runtime identity, and a new
 *      compute window at the new size (`metadata.resizedSize`, read once by
 *      `resume-stopped-sandbox.ts`);
 *   5. the inbox hold the stop set is released, and a turn that was running
 *      gets one message that tells the agent to continue.
 *
 * A failure before the provider resized the box restores the size the row had
 * and leaves the box stopped, with `sessionResizeError` on the row.
 */
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { isMyKortixSandboxSlug } from '@kortix/shared';
import { mintWireMessageIdAbove as mintWireMessageId } from '@kortix/sdk/wire-message-id';
import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { latestComputeSize } from '../../billing/services/compute-metering';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { tryGetProvider } from '../../platform/providers';
import type { SandboxProvider } from '../../platform/providers/contract';
import {
  RESIZED_SIZE_KEY,
  currentSessionSize,
  decideSessionResize,
  sessionSizeOf,
  sessionSizeText,
  type SessionBoxSize,
  type SessionResizeCaller,
  type SessionResizeRequest,
} from '../../platform/services/session-box-size';
import { trackDetached } from '../../shared/drain';
import { db } from '../../shared/db';
import { defaultEnvironmentSize } from '../../snapshots/templates';
import { readSessionTurnStates } from '../lib/session-turn-read';
import { sandboxSlugFromSessionMetadata } from '../lib/session-sandbox-metadata';
import { isTerminalStage, START_AWAIT_MAX_MS } from './await-stage';
import { drainSessionLifecycleQueue } from './drain';
import { enqueueContinueSessionCommand } from './enqueue-commands';
import { enqueueReleasingHold, releaseInboxHold } from './inbox-rows';
import { stripMetadataKeys } from './sandbox-metadata-sql';
import { startSession } from './start-session';
import { stopSession } from './stop';
import type { StartSessionCommand } from './types';

/** The claim one resize holds on the row. A second resize meanwhile answers 409. */
export const RESIZE_CLAIM_KEY = 'sessionResize';
/** A claim older than this is a dead process's: a new resize may take the row. */
const RESIZE_CLAIM_LEASE_MS = 10 * 60_000;
/** The request may come from inside the box: its answer leaves before the box stops. */
const RESIZE_STOP_DELAY_MS = 2_000;
/** How long the detached restart waits for the stop to settle, and for the runtime to be ready. */
const RESIZE_STOP_SETTLE_MS = 90_000;
const RESIZE_START_BUDGET_MS = 5 * 60_000;

export interface ResizeSessionInput {
  loaded: StartSessionCommand['loaded'];
  projectId: string;
  sessionId: string;
  caller: SessionResizeCaller;
  request: SessionResizeRequest;
}

export type ResizeSessionResult =
  | { status: 200; body: { size: SessionBoxSize; restarted: false } }
  | { status: 202; body: { size: SessionBoxSize; restarting: true } }
  | { status: 400 | 403 | 409; body: { error: string; code: string } };

function wireSize(size: SessionBoxSize) {
  return { cpu: size.cpu, memoryGb: size.memoryGb, diskGb: size.diskGb };
}

export async function resizeSession(input: ResizeSessionInput): Promise<ResizeSessionResult> {
  const { loaded, projectId, sessionId, caller } = input;
  const accountId = loaded.row.accountId;
  const [session] = await db
    .select({ metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  const [box] = await db
    .select()
    .from(sessionSandboxes)
    .where(
      and(
        eq(sessionSandboxes.sessionId, sessionId),
        eq(sessionSandboxes.projectId, projectId),
        eq(sessionSandboxes.accountId, accountId),
      ),
    )
    .limit(1);

  const sessionMetadata = (session?.metadata ?? {}) as Record<string, unknown>;
  const workspaceDefault = await defaultEnvironmentSize(projectId, loaded.row.metadata).catch(() => null);
  const myKortix = isMyKortixSandboxSlug(sandboxSlugFromSessionMetadata(sessionMetadata));
  const current = currentSessionSize({
    billed: box?.externalId ? await latestComputeSize(box.sandboxId).catch(() => null) : null,
    saved: sessionSizeOf(box?.metadata) ?? sessionSizeOf(sessionMetadata),
    fallback: myKortix ? workspaceDefault : null,
  });
  const decision = decideSessionResize({ sessionId, caller, current, request: input.request, workspaceDefault });
  if (!decision.ok) return { status: decision.status, body: { error: decision.error, code: decision.code } };
  const size = decision.size;
  if (!decision.changed) return { status: 200, body: { size, restarted: false } };

  // No box: the size waits for the box the next start creates.
  if (!box || (!box.externalId && box.status !== 'provisioning')) {
    await saveSessionSize(sessionId, size);
    if (box) {
      await db
        .update(sessionSandboxes)
        .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify({ size: wireSize(size) })}::jsonb` })
        .where(eq(sessionSandboxes.sandboxId, box.sandboxId));
    }
    logger.info('[session-resize] saved for the next box', { sessionId, size });
    return { status: 200, body: { size, restarted: false } };
  }
  if (box.status === 'provisioning') {
    return {
      status: 409,
      body: { error: "The session's computer is starting. Resize it once it runs.", code: 'operation_in_progress' },
    };
  }
  if (box.status !== 'active' && box.status !== 'stopped') {
    return {
      status: 409,
      body: { error: 'Start the session, then resize its computer.', code: 'session_not_resizable' },
    };
  }
  const provider = (config.ALLOWED_SANDBOX_PROVIDERS as readonly string[]).includes(box.provider)
    ? tryGetProvider(box.provider)
    : null;
  if (!provider?.resize) {
    return {
      status: 409,
      body: { error: `A session's computer on ${box.provider} cannot be resized.`, code: 'session_resize_unsupported' },
    };
  }

  // Claim the row and save the size in one statement: a second resize meanwhile gets 409.
  const resizeId = randomUUID();
  const now = new Date();
  const previousSize = (box.metadata as Record<string, unknown> | null)?.size ?? null;
  const claimed = await db
    .update(sessionSandboxes)
    .set({
      metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify({
        size: wireSize(size),
        [RESIZE_CLAIM_KEY]: { id: resizeId, startedAt: now.toISOString(), previousSize, by: caller.kind },
      })}::jsonb`,
      updatedAt: now,
    })
    .where(
      and(
        eq(sessionSandboxes.sandboxId, box.sandboxId),
        // The key is a literal: `jsonb -> $1` cannot choose between text and integer.
        sql`(${sessionSandboxes.metadata}->'sessionResize'->>'startedAt' is null
          or (${sessionSandboxes.metadata}->'sessionResize'->>'startedAt')::timestamptz < ${new Date(now.getTime() - RESIZE_CLAIM_LEASE_MS).toISOString()}::timestamptz)`,
      ),
    )
    .returning({ sandboxId: sessionSandboxes.sandboxId });
  if (claimed.length === 0) {
    return {
      status: 409,
      body: { error: "This session's computer is already being resized. Try again in a few minutes.", code: 'operation_in_progress' },
    };
  }
  await saveSessionSize(sessionId, size);

  const turnRunning = ((await readSessionTurnStates([sessionId]).catch(() => null))?.get(sessionId)?.turns.length ?? 0) > 0;
  logger.info('[session-resize] accepted', { sessionId, resizeId, from: current, to: size, by: caller.kind, turnRunning });
  trackDetached(
    restartAtSize({
      ...input,
      resizeId,
      sandboxId: box.sandboxId,
      externalId: box.externalId!,
      resize: (externalId, fields) => provider.resize!(externalId, fields),
      current,
      size,
      previousSize,
      turnRunning,
    }).catch((err) =>
      logger.error('[session-resize] the restart threw', {
        sessionId,
        resizeId,
        error: err instanceof Error ? err.message : String(err),
      }),
    ),
  );
  return { status: 202, body: { size, restarting: true } };
}

/** `project_sessions.metadata.size`: a box that replaces this one is created at it. */
async function saveSessionSize(sessionId: string, size: SessionBoxSize): Promise<void> {
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || ${JSON.stringify({ size: wireSize(size) })}::jsonb` })
    .where(eq(projectSessions.sessionId, sessionId));
}

interface RestartAtSize extends ResizeSessionInput {
  resizeId: string;
  sandboxId: string;
  externalId: string;
  resize: NonNullable<SandboxProvider['resize']>;
  current: SessionBoxSize;
  size: SessionBoxSize;
  previousSize: unknown;
  turnRunning: boolean;
}

/** The detached half: stop, resize, start, tell the agent. Every phase logs. */
async function restartAtSize(job: RestartAtSize): Promise<void> {
  const { sessionId, resizeId } = job;
  const log = (phase: string, extra: Record<string, unknown> = {}) =>
    logger.info(`[session-resize] ${phase}`, { sessionId, resizeId, ...extra });
  await Bun.sleep(RESIZE_STOP_DELAY_MS);

  // 1. Stop through the Kortix stop: turn, inbox hold, compute window, row.
  log('stopping');
  const [row] = await db
    .select({ status: sessionSandboxes.status })
    .from(sessionSandboxes)
    .where(eq(sessionSandboxes.sandboxId, job.sandboxId))
    .limit(1);
  if (row?.status === 'active') {
    const stopped = await stopSession({
      projectId: job.projectId,
      sessionId,
      accountId: job.loaded.row.accountId,
      userId: job.loaded.userId,
      stoppedBy: job.caller.kind === 'person' ? job.loaded.userId : null,
      resumes: true,
    });
    if (stopped.status >= 400 && stopped.status !== 409) {
      return failResize(job, `The computer did not stop: ${String(stopped.body.error ?? stopped.status)}`);
    }
  }
  if (!(await waitForStopped(job.sandboxId))) {
    return failResize(job, `The computer did not stop within ${RESIZE_STOP_SETTLE_MS / 1000} s.`);
  }
  log('stopped');

  // 2. Resize: Platinum boots the stopped box at the new size. Only changed fields go.
  const changed: { cpuCores?: number; memoryGb?: number; diskGb?: number } = {};
  if (job.size.cpu !== job.current.cpu) changed.cpuCores = job.size.cpu;
  if (job.size.memoryGb !== job.current.memoryGb) changed.memoryGb = job.size.memoryGb;
  if (job.size.diskGb !== job.current.diskGb) changed.diskGb = job.size.diskGb;
  try {
    await job.resize(job.externalId, changed);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return failResize(
      job,
      `The provider refused the resize${typeof code === 'string' ? ` (${code})` : ''}: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`,
    );
  }
  await db
    .update(sessionSandboxes)
    .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify({ [RESIZED_SIZE_KEY]: wireSize(job.size) })}::jsonb` })
    .where(eq(sessionSandboxes.sandboxId, job.sandboxId));
  log('resized', { size: job.size });

  // 3. Open through the Kortix start: readiness, runtime identity, a compute window at the new size.
  const stage = await openUntilReady(job).catch((err: unknown) => {
    logger.warn('[session-resize] the open failed', { sessionId, error: err instanceof Error ? err.message : String(err) });
    return 'error';
  });
  log('started', { stage });

  // 4. The stop held the queue; release it. A turn that ran gets one message to continue.
  await releaseInboxHold(sessionId).catch((err) =>
    logger.warn('[session-resize] releasing the inbox hold failed', { sessionId, error: err instanceof Error ? err.message : String(err) }),
  );
  if (job.turnRunning) await tellAgentToContinue(job).catch((err) =>
    logger.warn('[session-resize] the continue message failed', { sessionId, error: err instanceof Error ? err.message : String(err) }),
  );
  await db
    .update(sessionSandboxes)
    .set({
      metadata: sql`${stripMetadataKeys([RESIZE_CLAIM_KEY, 'sessionResizeError', 'sessionResizeFailedAt'])} || ${JSON.stringify({
        sessionResizedAt: new Date().toISOString(),
        ...(stage === 'ready' ? {} : { sessionResizeError: `The computer was resized, and the session did not become ready (${stage}).` }),
      })}::jsonb`,
    })
    .where(eq(sessionSandboxes.sandboxId, job.sandboxId));
  log('done', { stage });
}

async function waitForStopped(sandboxId: string): Promise<boolean> {
  const deadline = Date.now() + RESIZE_STOP_SETTLE_MS;
  for (;;) {
    const [row] = await db
      .select({ status: sessionSandboxes.status })
      .from(sessionSandboxes)
      .where(eq(sessionSandboxes.sandboxId, sandboxId))
      .limit(1);
    if (row?.status === 'stopped') return true;
    if (!row || Date.now() >= deadline) return false;
    await Bun.sleep(1_000);
  }
}

/** `startSession` with the long-poll, again until ready, failed, or the budget ends. */
async function openUntilReady(job: RestartAtSize): Promise<string> {
  const deadline = Date.now() + RESIZE_START_BUDGET_MS;
  let stage = 'pending';
  while (Date.now() < deadline) {
    const [session] = await db
      .select({
        status: projectSessions.status,
        sandboxProvider: projectSessions.sandboxProvider,
        baseRef: projectSessions.baseRef,
        agentName: projectSessions.agentName,
        runtimeSessionId: projectSessions.runtimeSessionId,
        accountId: projectSessions.accountId,
        metadata: projectSessions.metadata,
      })
      .from(projectSessions)
      .where(eq(projectSessions.sessionId, job.sessionId))
      .limit(1);
    if (!session) return 'missing';
    const result = await startSession({
      source: 'system:session-resize',
      loaded: job.loaded,
      visible: { row: session },
      projectId: job.projectId,
      sessionId: job.sessionId,
      waitMs: START_AWAIT_MAX_MS,
      wakeIntentAt: new Date(),
    });
    stage = result.start.stage;
    if (isTerminalStage(stage) || result.start.retriable === false) return stage;
  }
  return stage;
}

/** The one message a turn that the restart cut gets once the box is back. */
export function resizeContinueText(size: SessionBoxSize, by: SessionResizeCaller['kind']): string {
  return (
    `This session's computer restarted at ${sessionSizeText(size)} (asked by ${by === 'agent' ? 'the agent' : 'a person'}). ` +
    'Files in /workspace are kept; processes that were running stopped. Continue the task.'
  );
}

async function tellAgentToContinue(job: RestartAtSize): Promise<void> {
  const text = resizeContinueText(job.size, job.caller.kind);
  const idempotencyKey = `session-resize:${job.sessionId}:${job.resizeId}`;
  await enqueueReleasingHold(job.sessionId, (hold) =>
    enqueueContinueSessionCommand({
      source: 'system:session-resize',
      projectId: job.projectId,
      accountId: job.loaded.row.accountId,
      sessionId: job.sessionId,
      actorUserId: job.loaded.userId,
      text,
      // Harness context, not a person's words: the transcript shows a notice.
      parts: [{ type: 'text', text, synthetic: true }],
      idempotencyKey,
      clientMessageId: `session-resize:${job.resizeId}`,
      wireMessageId: mintWireMessageId({ nowMs: Date.now() }).id,
      remintOnDelivery: true,
      ...(hold ?? {}),
    }),
  );
  drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => {});
}

/**
 * The box did not reach its new size: the row gets back the size it had, keeps
 * the box stopped, and says why (`sessionResizeError`). The session row keeps
 * no size the box does not have either.
 */
async function failResize(job: RestartAtSize, reason: string): Promise<void> {
  logger.error('[session-resize] failed; the computer stays stopped at its old size', {
    sessionId: job.sessionId,
    resizeId: job.resizeId,
    reason,
  });
  const restore = job.previousSize ? { size: job.previousSize } : {};
  await db
    .update(sessionSandboxes)
    .set({
      metadata: sql`${stripMetadataKeys([RESIZE_CLAIM_KEY, RESIZED_SIZE_KEY, 'size'])} || ${JSON.stringify({
        ...restore,
        sessionResizeError: reason,
        sessionResizeFailedAt: new Date().toISOString(),
      })}::jsonb`,
    })
    .where(eq(sessionSandboxes.sandboxId, job.sandboxId));
  await db
    .update(projectSessions)
    .set({ metadata: sql`${stripMetadataKeys(['size'], projectSessions.metadata)} || ${JSON.stringify(restore)}::jsonb` })
    .where(eq(projectSessions.sessionId, job.sessionId));
}
