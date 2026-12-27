/**
 * The stream signals the app sends when it comes back to the foreground.
 * `visible` always: it re-reads the saved session log and the transcript
 * tail. iOS suspends sockets a few seconds into the background, but the SDK
 * reconnects on `visible` only after 60 s of silence, so a short app switch
 * could leave a dead stream reading as connected for up to a minute. After
 * `RESUME_RECONNECT_AFTER_MS` in the background the app also asks for a fresh
 * connection (`retry`); the box replays what the gap missed.
 */
export const RESUME_RECONNECT_AFTER_MS = 10_000;

export function resumeSignals(backgroundedAtMs: number | null, nowMs: number): ('visible' | 'retry')[] {
  if (backgroundedAtMs !== null && nowMs - backgroundedAtMs >= RESUME_RECONNECT_AFTER_MS) return ['visible', 'retry'];
  return ['visible'];
}
