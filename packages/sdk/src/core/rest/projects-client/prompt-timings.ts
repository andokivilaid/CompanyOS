import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * A client's share of a prompt's time to first output, each step in
 * milliseconds on the client's own clock, from the moment the person pressed
 * Send. The API adds them to the prompt's speed record (the server's steps are
 * already there). Name the prompt by `message_id`, or by `first: true` for the
 * session's first prompt when it was sent with the session create.
 */
export interface PromptTimingReport {
  /** The prompt's message id, as the prompt POST answered it. */
  message_id?: string;
  /** The session's first prompt, sent with the session create. */
  first?: true;
  /** Send → the prompt request left (uploads, the session create). */
  client_send_ms?: number;
  /** The prompt request left → its answer arrived. */
  client_post_ms?: number;
  /** Send → the reply's first content showed. */
  client_visible_ms?: number;
}

/**
 * Report this client's steps of a prompt its person sent. Only that person may
 * report it; the API answers 404 for any other prompt, which this throws.
 */
export async function reportPromptTiming(projectId: string, sessionId: string, report: PromptTimingReport): Promise<void> {
  unwrap(
    await backendApi.post<{ ok: true }>(
      `/workspaces/${projectId}/sessions/${encodeURIComponent(sessionId)}/prompt-timings`,
      report,
    ),
  );
}
