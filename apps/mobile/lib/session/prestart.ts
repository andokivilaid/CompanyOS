/**
 * The `/start` a session open sends at the tap (lib/session/project-connect.ts),
 * before the connecting view renders. The connect loop's first attempt takes
 * it instead of sending a second `/start`. Pure, so it is tested without
 * React.
 */
export interface Prestart<T> {
  sessionId: string;
  /** When the request went out (ms). */
  at: number;
  start: Promise<T>;
}

/** An older answer may describe a state the session has left: send a fresh `/start`. */
export const PRESTART_MAX_AGE_MS = 5_000;

/** The prestart the connect loop may use for `sessionId`, or null to send its own `/start`. */
export function usablePrestart<T>(
  prestart: Prestart<T> | null,
  sessionId: string,
  now: number
): Promise<T> | null {
  if (!prestart || prestart.sessionId !== sessionId) return null;
  if (now - prestart.at > PRESTART_MAX_AGE_MS) return null;
  return prestart.start;
}
