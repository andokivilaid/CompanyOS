import { logger } from '../../lib/logger';

/**
 * The answer of a finished session turn, for channels that relay it by text.
 *
 * `publishTurnEnd` (projects/routes/turn-stream-handlers.ts) calls
 * `notifyTurnAnswer` once per settled top-level turn, and the box reaper
 * (projects/reaping/box-reaper.ts) once per turn it closes because its end
 * never reached the API. A channel adapter
 * registers a listener at import and decides by itself whether anyone waits
 * for this session's answer (iMessage: a handle with a pending prompt). This
 * module names no platform.
 */
export interface TurnAnswer {
  /** Null when the caller does not know it (the reaper). */
  projectId: string | null;
  sessionId: string;
  status: 'idle' | 'error';
  /** A person stopped the turn: `status` is 'error', but nothing failed. */
  aborted: boolean;
  finalText?: string;
  turnMessageId: string | null;
  errorMessage: string | null;
  /**
   * The idempotency key of the queued prompt this turn end promoted, or null.
   * That prompt has not run yet, so this turn's answer is not its answer.
   */
  promotedPromptKey: string | null;
}

type TurnAnswerListener = (answer: TurnAnswer) => Promise<void>;

// replica-local: listeners register at import; every replica registers the same set.
const listeners: TurnAnswerListener[] = [];

export function registerTurnAnswerListener(listener: TurnAnswerListener): void {
  if (!listeners.includes(listener)) listeners.push(listener);
}

/** Run every listener. A failure is logged and swallowed: one channel never blocks another or the turn end. */
export async function notifyTurnAnswer(answer: TurnAnswer): Promise<void> {
  await Promise.all(
    listeners.map(async (listener) => {
      try {
        await listener(answer);
      } catch (err) {
        logger.warn('[turn-answer] listener failed', {
          sessionId: answer.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );
}
