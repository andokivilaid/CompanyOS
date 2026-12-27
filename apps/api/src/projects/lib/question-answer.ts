/**
 * Answer an agent's pending question for a person. One path for every surface
 * that answers: the asks route (`POST /asks/:askId/answer`), a reaction on the
 * question in a channel thread, a chip under it, and a push notification action.
 *
 * Closing the row is a compare-and-set (`resolvePendingQuestion`): the first
 * answer wins and every later one gets `already_answered`, so two people
 * answering at once produce one message.
 */
import type { RuntimeQuestion } from '@kortix/api-contract/transcript';
import { mayResolveApproval, type ApprovalCaller } from './approval-authority';
import type { AskSessionRow } from './session-ask-sessions';
import { renderAnswerPrompt, resolvePendingQuestion } from './pending-questions';
import { releaseRuntimeQuestion } from '../session-lifecycle/release-runtime-question';
import { deliverThroughQueue } from '../session-lifecycle';

/** An ask's two sessions: the one that asked and the one a person sees it in. */
export interface AskSessions {
  session_id: string;
  surface_session_id: string;
}

/** May this caller decide asks of `session`, or of the session a person opens for it? */
export function mayDecideAsk(caller: ApprovalCaller, sessions: Map<string, AskSessionRow>, ask: AskSessions): boolean {
  for (const id of new Set([ask.session_id, ask.surface_session_id])) {
    const row = sessions.get(id);
    if (!row) continue;
    const verdict = mayResolveApproval({ ...caller, targetSessionOrigin: row.origin, targetSessionCreatedBy: row.createdBy });
    if (verdict.allowed) return true;
  }
  return false;
}

/**
 * An ask whose thread sits in a private channel the caller is not in does not
 * exist for them, a manager included: the decision writes into that thread.
 */
export function askInHiddenSpace(
  sessions: Map<string, AskSessionRow>,
  ask: { sessionId: string; surfaceSessionId: string | null },
  hidden: ReadonlySet<string>,
): boolean {
  const row = sessions.get(ask.surfaceSessionId ?? ask.sessionId) ?? sessions.get(ask.sessionId);
  return !!row?.spaceId && hidden.has(row.spaceId);
}

/**
 * A question's quorum: an integer from 2 to 20 on a single-choice question.
 * Anything else (absent, 1, out of range, a multiple-choice question) is null:
 * the first answer resolves it.
 */
export function questionQuorum(value: unknown, multiple: boolean): number | null {
  if (multiple || typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 2 && value <= 20 ? value : null;
}

/** True when `answers` is a non-empty list of string lists: one list per question. */
export function isAnswerList(answers: unknown): answers is string[][] {
  return Array.isArray(answers) && answers.length > 0 && answers.every((a) => Array.isArray(a) && a.every((v) => typeof v === 'string'));
}

export type QuestionAnswerOutcome =
  | { ok: true; delivery: 'delivered' | 'queued' | 'failed' | 'no-session' }
  | { ok: false; code: 'ALREADY_ANSWERED' };

/**
 * Close the question with `answers` and hand them to the agent: live to the
 * waiting call when it still waits, else as a follow-up message in the session.
 */
export async function answerPendingQuestion(input: {
  question: { sessionId: string; requestId: string; questions: RuntimeQuestion[] };
  answers: string[][];
  userId: string;
  /** `userId` answered in the app: the drain re-checks they may run the agent
   *  the follow-up runs (`checkSenderAgent`). */
  checkSenderAgent?: boolean;
}): Promise<QuestionAnswerOutcome> {
  const { question, answers } = input;
  const claimed = await resolvePendingQuestion({ sessionId: question.sessionId, requestId: question.requestId, answers });
  if (!claimed) return { ok: false, code: 'ALREADY_ANSWERED' };
  const released = await releaseRuntimeQuestion(question.sessionId, question.requestId, answers);
  if (released === 'released') return { ok: true, delivery: 'delivered' };
  const text = renderAnswerPrompt(question.questions, answers);
  const outcome = await deliverThroughQueue(
    {
      source: 'ui',
      idempotencyKey: `question:${question.sessionId}:${question.requestId}`,
      sessionId: question.sessionId,
      text,
      // Harness context, not the person's words: the transcript draws it as the answered question.
      parts: [{ type: 'text', text, synthetic: true }],
      userId: input.userId,
      ...(input.checkSenderAgent ? { checkSenderAgent: true } : {}),
    },
    { wait: false },
  );
  return { ok: true, delivery: outcome };
}
