import type { ChangeRequest } from '@kortix/sdk';

/**
 * The requests of `sessionId` that wait on a person, newest first. One that
 * auto-merge checks right now waits on nobody yet.
 */
export function changeRequestsAwaitingPerson(
  requests: readonly ChangeRequest[],
  sessionId: string | undefined,
): ChangeRequest[] {
  if (!sessionId) return [];
  return requests
    .filter(
      (cr) =>
        cr.origin_session_id === sessionId && cr.status === 'open' && cr.auto_merge?.status !== 'checking',
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
