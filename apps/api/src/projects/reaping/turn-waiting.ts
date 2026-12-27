/**
 * Does a running turn wait on a person, and does anybody attend its session?
 * The reaper's two questions for a turn that renews nothing while it waits
 * (KRTX-1739, `holdWaitingTurn` in box-reaper.ts).
 */
import type { RuntimePending } from '@kortix/api-contract/runtime-relay';
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { fetchRuntimePending } from '../lib/session-runtime-transport';
import { isUnattendedSession } from '../session-lifecycle/unattended-runtime-recovery';

/** What a turn waits on when it waits on a person. */
export type TurnWait = 'permission' | 'question';

/** The turn waits on a person, still works (`none`), or this read cannot tell. */
export type TurnWaitReading = TurnWait | 'none' | 'unknown';

/**
 * What the turn on the runtime conversation `rootId` waits on, read from
 * `GET /kortix/runtime/pending` (`runtime.log.v1`). The answer covers one session: its root
 * thread `rootId` and its subagent threads, each a child of the root (pi files
 * every subagent under the root). `busy` and `compacting` threads run.
 *
 * `unknown` when the answer does not have the `RuntimePending` shape, or does
 * not list `rootId`.
 */
export function turnWaitingInPending(pending: unknown, rootId: string): TurnWaitReading {
  const { statuses, permissions, questions } = (pending ?? {}) as Partial<Record<keyof RuntimePending, unknown>>;
  if (!Array.isArray(permissions) || !Array.isArray(questions)) return 'unknown';
  if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) return 'unknown';
  // The box always lists its root. Without `rootId` it answers about another root (a stale id).
  if (!Object.hasOwn(statuses, rootId)) return 'unknown';
  const running = Object.entries(statuses as Record<string, unknown>)
    .filter(([, status]) => status === 'busy' || status === 'compacting')
    .map(([id]) => id);
  const askers = new Map<string, TurnWait>();
  for (const [kind, list] of [['question', questions], ['permission', permissions]] as const) {
    for (const ask of list) {
      const conversationId = (ask as { thread_id?: unknown } | null)?.thread_id;
      if (typeof conversationId === 'string' && running.includes(conversationId)) askers.set(conversationId, kind);
    }
  }
  if (askers.size === 0 || running.some((id) => id !== rootId && !askers.has(id))) return 'none';
  return [...askers.values()].includes('permission') ? 'permission' : 'question';
}

/** Ask the daemon whether the turn on `runtimeSessionId` waits on a person. Never throws. */
export async function observeTurnWaiting(
  externalId: string,
  runtimeSessionId: string,
): Promise<TurnWaitReading> {
  const pending = await fetchRuntimePending({ externalId });
  return pending.ok ? turnWaitingInPending(pending.body, runtimeSessionId) : 'unknown';
}

/**
 * Did a cron, schedule, trigger or system flow start this session? One
 * primary-key read. A worker session (`spawned_by_session`) is deliberately not
 * unattended here: its asks still push the person who started the coordinator,
 * and that person may answer.
 */
export async function sessionIsUnattended(sessionId: string): Promise<boolean> {
  const [session] = await db
    .select({ origin: projectSessions.origin })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return session ? isUnattendedSession({ origin: session.origin, metadata: null }) : false;
}
