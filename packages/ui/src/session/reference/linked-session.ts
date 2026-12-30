'use client';

import { getWorkspaceSession, sessionWorkState, type ProjectSession, type SessionWorkState } from '@kortix/sdk';
import { findCachedWorkspaceSession, qk } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import type { SessionDisplayStatus } from '../actions/session-label';

const STATUS_OF_WORK: Record<SessionWorkState, SessionDisplayStatus> = {
  running: 'running',
  completed: 'done',
  idle: 'done',
  failed: 'failed',
  stopped: 'stopped',
};

/** What the session does now. A question or an approval comes first: the agent waits on it. */
export function linkedStatusOf(session: ProjectSession): SessionDisplayStatus {
  return session.attention ? 'needs-you' : STATUS_OF_WORK[sessionWorkState(session)];
}

/** How often a session that works is read again, while something on screen names it. */
const WORKING_POLL_MS = 15_000;

/** The session a message names. A row a session list already holds draws at once. */
export function useLinkedSession(projectId: string, sessionId: string, enabled = true) {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.project.session(projectId, sessionId),
    queryFn: () => getWorkspaceSession(projectId, sessionId, { showErrors: false }),
    placeholderData: () =>
      findCachedWorkspaceSession(client, projectId, (row) => row.session_id === sessionId && row.can_access !== false),
    enabled,
    staleTime: 60_000,
    refetchInterval: (query) => (query.state.data && linkedStatusOf(query.state.data) === 'running' ? WORKING_POLL_MS : false),
    retry: false,
  });
}
