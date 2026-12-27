/**
 * Where a project was left: the project session on screen (null for project
 * home or a tool page) and when. A cold start into the project reopens that
 * thread when it was on screen within `RESTORE_THREAD_WINDOW_MS`
 * (components/session/use-last-viewed-thread.ts). Stored per project in the
 * tab store, which a sign-out resets.
 */
export interface LastViewed {
  /** The project session id on screen; null when home or a page was. */
  sessionId: string | null;
  /** When it was last on screen (ms). */
  at: number;
}

/** iOS kills a backgrounded app within minutes; past this, a reopen starts at home. */
export const RESTORE_THREAD_WINDOW_MS = 30 * 60_000;

/** The thread a cold start reopens, or null for project home. */
export function threadToRestore(last: LastViewed | null | undefined, now: number): string | null {
  if (!last?.sessionId) return null;
  const age = now - last.at;
  if (!(age >= 0) || age > RESTORE_THREAD_WINDOW_MS) return null;
  return last.sessionId;
}

/** Persisted entries from storage, keeping only well-formed ones. */
export function sanitizeLastViewed(value: unknown): Record<string, LastViewed> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, LastViewed> = {};
  for (const [projectId, entry] of Object.entries(value as Record<string, unknown>)) {
    const candidate = entry as Partial<LastViewed> | null;
    if (
      candidate &&
      typeof candidate === 'object' &&
      (candidate.sessionId === null || typeof candidate.sessionId === 'string') &&
      typeof candidate.at === 'number' &&
      Number.isFinite(candidate.at)
    ) {
      out[projectId] = { sessionId: candidate.sessionId, at: candidate.at };
    }
  }
  return out;
}
