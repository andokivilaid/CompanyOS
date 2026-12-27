'use client';

/**
 * `useSessionComputer(projectId, sessionId)`: whether this session has the
 * person's own computer, read from the session's daemon
 * (`session(pid, sid).computerStatus()`, `GET /kortix/computer`).
 *
 * - Reads THIS session's runtime from the session-runtime registry, never the
 *   globally active one. Before the session has a runtime it makes no request
 *   and looks again every 3 s.
 * - Then polls every 30 s, only while the page is visible. A poll never asks
 *   for a link: only `link()` does (`?link=1`). The daemon answers that at
 *   once, before the link opens, so `link()` reads once more 3 s later.
 * - A daemon older than the computer link answers 404: `status` is `null` and
 *   the poll stops. A host hides its control.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  getSessionComputerStatus,
  type SessionComputerStatus,
} from '../core/session/computer-status';
import { getSessionRuntime } from '../core/session/session-runtime-registry';
import { qk } from './query-keys';

/** One read: whether the session had a runtime to ask, and its answer. */
interface SessionComputerRead {
  runtime: boolean;
  status: SessionComputerStatus | null;
}

const WAIT_FOR_RUNTIME_MS = 3_000;
const POLL_MS = 30_000;
/** `?link=1` answers before the link opens: read once more this long after it. */
const AFTER_LINK_MS = 3_000;

/** Internal: one read of the session's computer status. Exported for tests. */
export async function readSessionComputer(
  projectId: string,
  sessionId: string,
  link = false,
): Promise<SessionComputerRead> {
  const runtimeUrl = getSessionRuntime(projectId, sessionId)?.runtimeUrl;
  if (!runtimeUrl) return { runtime: false, status: null };
  return { runtime: true, status: await getSessionComputerStatus(runtimeUrl, { link }) };
}

/**
 * Internal: the poll interval after `read`. A failed read (`failed`) waits the
 * full 30 s, never the 3 s runtime wait. Exported for tests.
 */
export function sessionComputerPollMs(read: SessionComputerRead | undefined, failed = false): number | false {
  if (failed) return POLL_MS;
  if (!read?.runtime) return WAIT_FOR_RUNTIME_MS;
  return read.status ? POLL_MS : false;
}

export function useSessionComputer(
  projectId: string | null | undefined,
  sessionId: string | null | undefined,
  options: { enabled?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const enabled = Boolean(projectId && sessionId) && options.enabled !== false;
  const queryKey = qk.project.sessionComputer(projectId ?? '', sessionId ?? '');
  const query = useQuery({
    queryKey,
    queryFn: () => readSessionComputer(projectId!, sessionId!),
    enabled,
    staleTime: 15_000,
    retry: 1,
    refetchInterval: (current) => sessionComputerPollMs(current.state.data, current.state.status === 'error'),
    refetchIntervalInBackground: false,
  });
  const linkNow = useMutation({
    mutationFn: () => readSessionComputer(projectId!, sessionId!, true),
    onSuccess: (read) => {
      queryClient.setQueryData(queryKey, read);
      setTimeout(() => void queryClient.invalidateQueries({ queryKey }), AFTER_LINK_MS);
    },
  });
  const read = query.data;
  return {
    /**
     * `undefined` until the session's daemon answers; `null` when the daemon
     * predates the computer link (hide the control); otherwise the status.
     */
    status: read?.runtime ? read.status : undefined,
    /** The last read failed. */
    isError: query.isError,
    /** Ask the daemon to link the person's computer now. */
    link: () => linkNow.mutateAsync(),
    isLinking: linkNow.isPending,
  };
}
