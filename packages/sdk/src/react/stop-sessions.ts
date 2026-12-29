import { createKortix } from '../core/client/kortix';
import { ApiError } from '../core/http/api/errors';
import { platformConfig } from '../core/http/config';
import { holdSessionPrompts } from '../core/rest/projects-client';
import { STOP_HOLD_DEADLINE_MS } from './session-stop';

/** Stop one session's turn by ids alone: hold its inbox (bounded), then abort. */
async function stopSession(projectId: string, sessionId: string): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  // A failed or slow hold never costs the person their Stop.
  await Promise.race([
    holdSessionPrompts(projectId, sessionId, true).catch(() => undefined),
    new Promise((resolve) => {
      deadline = setTimeout(resolve, STOP_HOLD_DEADLINE_MS);
    }),
  ]);
  clearTimeout(deadline);
  const result = await createKortix(platformConfig()).session(projectId, sessionId).abort();
  if (result.error !== undefined) throw new ApiError('Stopping the session failed', { ...(result.response ? { status: result.response.status, response: result.response } : {}) });
}

/** Stop several sessions at once. Every one is tried; the first failure is thrown after all have answered. */
export async function stopSessions(projectId: string, sessionIds: readonly string[]): Promise<void> {
  const results = await Promise.allSettled(sessionIds.map((sessionId) => stopSession(projectId, sessionId)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}
