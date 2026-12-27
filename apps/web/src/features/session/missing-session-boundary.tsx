'use client';

import { ApiError, isSessionFresh, isSessionStartError, sessionStartKey, type ProjectSession } from '@kortix/sdk';
import { qk, useWorkspaceSession } from '@kortix/sdk/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

function findCachedSessionInLists(
  queryClient: ReturnType<typeof useQueryClient>,
  projectId: string,
  sessionId: string,
): ProjectSession | undefined {
  const entries = queryClient.getQueriesData<unknown>({
    queryKey: qk.project.sessionsScope(projectId),
  });
  for (const [, data] of entries) {
    if (!data) continue;
    if (Array.isArray(data)) {
      const hit = (data as ProjectSession[]).find((s) => s?.session_id === sessionId);
      if (hit) return hit;
    } else if (typeof data === 'object' && 'pages' in data && Array.isArray((data as { pages: unknown[] }).pages)) {
      for (const page of (data as { pages: Array<{ items?: ProjectSession[] }> }).pages) {
        const hit = page?.items?.find((s) => s?.session_id === sessionId);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

/**
 * The route owns the lifetime of every session-specific reader.
 *
 * An existing session's readers (`/start`, presence, the event streams, the
 * log, the turn, the panels) mount only once its row answered — or immediately
 * when the session is already present in a warm sidebar session-list cache.
 */
export function MissingSessionBoundary({
  projectId,
  sessionId,
  children,
  fallback,
  pending,
}: {
  projectId: string;
  sessionId: string;
  children: ReactNode;
  fallback: ReactNode;
  /** Painted while an existing session's row is read for the first time. */
  pending: ReactNode;
}) {
  const queryClient = useQueryClient();
  // A session this tab just created can 404 until its create lands; its
  // `/start` retries own that race. Read at mount: the page clears the mark.
  const [fresh] = useState(() => isSessionFresh(sessionId));
  // If the sidebar or session list already knows this session, mount the view
  // immediately instead of flashing a blank pending screen while the detail
  // endpoint revalidates in the background.
  const [knownInList] = useState(
    () => !fresh && Boolean(findCachedSessionInLists(queryClient, projectId, sessionId)),
  );
  const row = useWorkspaceSession(projectId, sessionId, { enabled: !fresh });
  const start = useQuery({
    queryKey: sessionStartKey(projectId, sessionId),
    queryFn: () => null,
    enabled: false,
  });
  // A fresh session's create/start race still retries: Query only publishes an
  // error after those retries finish. Cached session data is not a missing row.
  const startMissing =
    start.isError && isSessionStartError(start.error) && start.error.status === 404 && !start.data;
  const rowMissing = !fresh && row.error instanceof ApiError && row.error.status === 404;
  if (startMissing || rowMissing) return fallback;
  // Any other failure (5xx, network) mounts the session on its first try: the
  // page has its own error states, and a retrying row must not hold it.
  if (!fresh && !knownInList && row.isPending && row.failureCount === 0) return pending;
  return children;
}
