/**
 * The order of an agent switch and prompt admission (KRTX-5912), kept by the
 * session's own row.
 *
 * A switch holds the row `FOR UPDATE` while it reads the inbox and moves
 * `agent_name`. A prompt holds it `FOR KEY SHARE` while it is inserted: the
 * lock every insert into `session_lifecycle_commands` takes on its session
 * anyway (the foreign key), so no producer can slip a row between the two. So
 * a prompt is accepted either before a switch, which then refuses, or after it.
 *
 * A switch of a running box is not over when the row moves: the box still has
 * to load the agent, and a box that refuses puts the old agent back. Until
 * then the row carries `metadata.agent_switch`, a lease. A prompt waits it out
 * before it is accepted (`withSessionAgent`), and a message any other producer
 * queued waits before it is delivered (`executeQueuedContinue`): none runs an
 * agent that may be taken back.
 */
import { projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import type { SERVER_MANAGED_SESSION_METADATA_KEYS } from './session-metadata-keys';
import { projectSessionMetadataMerge } from './session-metadata-merge';

const SWITCH_KEY = 'agent_switch' satisfies (typeof SERVER_MANAGED_SESSION_METADATA_KEYS)[number];
/** Renewed while the switch runs, so it only ends one whose API process died. */
const SWITCH_LEASE_MS = 60_000;
const SWITCH_RENEW_MS = 15_000;
/** Below the 25 s request deadline: the caller gets a reason, not a 503. */
const SETTLE_WAIT_MS = 15_000;
const SETTLE_POLL_MS = 250;

export type SessionAgentTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Returned by a `withSessionAgent` callback to try again once the running switch settled. */
export const SWITCH_IN_PROGRESS = Symbol('agent switch in progress');

/** The session's saved agent is not the one the caller was checked for; null: a switch is still running. */
export class SessionAgentMoved extends Error {
  constructor(readonly agentName: string | null) {
    super(agentName ? `The session now runs the agent '${agentName}'.` : 'The session is switching its agent.');
    this.name = 'SessionAgentMoved';
  }
}

/** Is a switch of this session still loading its agent into the box? */
export function agentSwitchInProgress(metadata: unknown): boolean {
  const lease = (metadata as Record<string, { until?: unknown } | undefined> | null)?.[SWITCH_KEY];
  return typeof lease?.until === 'number' && lease.until > Date.now();
}

const lease = (id: string) => projectSessionMetadataMerge({ [SWITCH_KEY]: { id, until: Date.now() + SWITCH_LEASE_MS } });
const holdsLease = (sessionId: string, id: string) =>
  and(eq(projectSessions.sessionId, sessionId), sql`${projectSessions.metadata}->${SWITCH_KEY}->>'id' = ${id}`);

/** `agentSwitchInProgress`, read now. */
export async function sessionIsSwitchingAgent(sessionId: string): Promise<boolean> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return agentSwitchInProgress(row?.metadata);
}

/** Renew the lease until the returned function is called: a reload can outlast any fixed one. */
export function keepAgentSwitch(sessionId: string, switchId: string, everyMs = SWITCH_RENEW_MS): () => void {
  const timer = setInterval(() => {
    void db.update(projectSessions).set({ metadata: lease(switchId) }).where(holdsLease(sessionId, switchId))
      .catch((error) => logger.warn('[sessions] agent switch lease not renewed', { session_id: sessionId, error: errorMessage(error) }));
  }, everyMs);
  return () => clearInterval(timer);
}

/**
 * Run `work` in a transaction that holds the session's row. `work` returns
 * `SWITCH_IN_PROGRESS` to wait for the running switch; after `SETTLE_WAIT_MS`
 * this throws `SessionAgentMoved(null)`.
 */
export async function withSessionAgent<T>(
  sessionId: string,
  lock: 'update' | 'key share',
  work: (tx: SessionAgentTx, session: { agentName: string | null; status: string | null; switching: boolean }) => Promise<T | typeof SWITCH_IN_PROGRESS>,
): Promise<T> {
  for (const deadline = Date.now() + SETTLE_WAIT_MS; ; await Bun.sleep(SETTLE_POLL_MS)) {
    const outcome = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ agentName: projectSessions.agentName, status: projectSessions.status, metadata: projectSessions.metadata })
        .from(projectSessions)
        .where(eq(projectSessions.sessionId, sessionId))
        .for(lock);
      return work(tx, { agentName: row?.agentName ?? null, status: row?.status ?? null, switching: agentSwitchInProgress(row?.metadata) });
    });
    if (outcome !== SWITCH_IN_PROGRESS) return outcome;
    if (Date.now() >= deadline) throw new SessionAgentMoved(null);
  }
}

/** Is the prompt with this idempotency key already accepted? */
export async function promptAccepted(idempotencyKey: string, reader: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [row] = await reader
    .select({ commandId: sessionLifecycleCommands.commandId })
    .from(sessionLifecycleCommands)
    .where(eq(sessionLifecycleCommands.idempotencyKey, idempotencyKey))
    .limit(1);
  return !!row;
}

/** Move the session to `to` inside `withSessionAgent`. `switchId`: the box runs, so the lease stays until `settleAgentSwitch`. */
export async function moveAgent(tx: SessionAgentTx, sessionId: string, to: string, switchId: string | null): Promise<void> {
  await tx
    .update(projectSessions)
    .set({ agentName: to, ...(switchId ? { metadata: lease(switchId) } : {}) })
    .where(eq(projectSessions.sessionId, sessionId));
}

/** Put the agent back; the switch keeps its lease, as the box may still have to load it. False when another writer moved it. */
export async function restoreAgent(sessionId: string, switchId: string, moved: string, back: string): Promise<boolean> {
  const restored = await db
    .update(projectSessions)
    .set({ agentName: back })
    .where(and(holdsLease(sessionId, switchId), eq(projectSessions.agentName, moved)))
    .returning({ sessionId: projectSessions.sessionId });
  return restored.length > 0;
}

/** End the switch: waiting prompts are accepted under the agent the row names now. */
export async function settleAgentSwitch(sessionId: string, switchId: string): Promise<void> {
  await db
    .update(projectSessions)
    .set({ metadata: sql`${projectSessions.metadata} - ${SWITCH_KEY}::text` })
    .where(holdsLease(sessionId, switchId));
}
