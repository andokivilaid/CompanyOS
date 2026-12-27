/**
 * What an existing thread shows while it has no turns. A session is created
 * with its first prompt (`createSessionCommitted` in `@kortix/shared`), so a thread with
 * no turns is still loading, unless a read answered with nothing. The empty
 * "new chat" hero is only for that answered, empty case: it must not stand
 * in for messages that have not arrived yet.
 */

/** How long a thread may load with nothing to show before it offers Try again. */
export const TRANSCRIPT_LOAD_TIMEOUT_MS = 10_000;

/** `slow`: no read failed, but none answered in time; the read may still land. */
export type TranscriptPlaceholder = 'none' | 'loading' | 'slow' | 'error';

export function transcriptPlaceholder(input: {
  turnCount: number;
  /** The saved session log answered (its record is in the store). */
  logAnswered: boolean;
  /** The runtime transcript answered (`useSessionSync().isLoading` is false). */
  runtimeAnswered: boolean;
  /** `useSessionSync().freshness`. */
  freshness: string;
  /** Time since the thread opened with no turns. */
  waitedMs: number;
}): TranscriptPlaceholder {
  if (input.turnCount > 0) return 'none';
  if (input.logAnswered || input.runtimeAnswered) return 'none';
  if (input.freshness === 'error') return 'error';
  if (input.waitedMs >= TRANSCRIPT_LOAD_TIMEOUT_MS) return 'slow';
  return 'loading';
}
