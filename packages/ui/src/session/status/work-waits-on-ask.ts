import type { SessionAsk, SessionAuditAction } from '@kortix/sdk';

import { isPendingAction } from '../panel/session-audit-shared';

/**
 * Whether the work that began at `startedAt` is the work an ask interrupted:
 * the ask came after it. Work that began after the ask is new, so it is not
 * waiting. Null: the start is unknown, so the ask counts. The session page and
 * the Agent's chat decide with this one rule. Pure.
 */
export function askCameAfter(askedAt: string, startedAt: string | null): boolean {
  return startedAt === null || Date.parse(startedAt) <= Date.parse(askedAt);
}

/**
 * The open request a session's running turn waits on: a connector approval or
 * an access request that this session itself asked during the turn. Its card
 * then replaces the busy line. A request of another session (a hidden worker's
 * ask shows here too), an answered or expired one, and one from before the turn
 * hold nothing. Live questions and permissions are the runtime's own and are
 * read apart. Pure.
 */
export function turnWaitsOnAsk(input: {
  sessionId: string | undefined;
  /** When the working turn began (ISO); null while unknown. */
  startedAt: string | null;
  /** The session's connector calls (`useSessionAudit`), decided ones included. */
  approvals: readonly SessionAuditAction[] | undefined;
  /** The open `access` and `grant` asks on this session's page. */
  access: readonly SessionAsk[];
}): 'approval' | 'access' | null {
  const { sessionId, startedAt } = input;
  if (!sessionId) return null;
  if (input.approvals?.some((call) => isPendingAction(call) && askCameAfter(call.at, startedAt))) return 'approval';
  if (input.access.some((ask) => ask.session_id === sessionId && askCameAfter(ask.asked_at, startedAt))) return 'access';
  return null;
}
