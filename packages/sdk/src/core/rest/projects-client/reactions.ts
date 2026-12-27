import { backendApi } from '../../http/api-client';
import { querySuffix } from '../../http/url';
import type { SessionAsk } from './asks';
import { unwrap } from './shared';

/**
 * Emoji reactions on channel thread messages (flag `channels`).
 *
 * A message inside a thread is named by its key: `root` (the thread's first
 * message), `reply:<message id>` (an agent reply, `replyMessageKey`),
 * `message:<message id>` (a person's later message, `threadMessageKey`) or
 * `question:<id>` (an agent question; the same id as its ask, `SessionAsk.id`).
 * ✅/👍 or ❌/👎 on an open question answers it when one option reads as yes
 * or no. On the agent's latest reply, sent with `confirm`, they also tell the
 * agent "yes" or "no" at once; the thread shows only the reaction. Every other
 * reaction is stored, shown and never starts a turn.
 */

/** One group of reactions: one thread, one message, one emoji. */
export interface MessageReactionGroup {
  session_id: string;
  message_key: string;
  emoji: string;
  count: number;
  user_ids: string[];
  /** The option this group picked on a question (an answer or a vote). Null: a plain reaction. */
  option: string | null;
}

/** The reaction to add or remove. */
export interface MessageReactionInput {
  message_key: string;
  emoji: string;
  /**
   * On the agent's latest reply of an idle thread: ✅/👍 or ❌/👎 also tells
   * the agent "yes" or "no" and starts its turn, once per reply. The thread
   * shows only the reaction under the reply, never a message.
   */
  confirm?: boolean;
}

/**
 * What a reaction did to a question: answered it, counted as a vote toward its
 * quorum, came too late, was refused (the caller may not decide it), or named
 * no open question of the thread. With `confirm` on a reply: whether it sent
 * the answer.
 */
export type MessageReactionAnswer =
  | { status: 'answered'; question_id: string; option: string; delivery: string }
  | { status: 'voted'; question_id: string; option: string; votes: number; quorum: number }
  | { status: 'already_answered'; question_id: string }
  | { status: 'not_allowed'; question_id: string }
  | { status: 'not_found'; question_id: string }
  /** `confirm` on a reply: the agent was told "yes" or "no" and its turn started. */
  | { status: 'confirmed'; intent: 'yes' | 'no'; delivery: string }
  /** `confirm` on a reply someone already answered: the reaction is only stored. */
  | { status: 'already_confirmed' };

export interface MessageReactionResult {
  ok: boolean;
  message_key: string;
  emoji: string;
  /** Null: a plain reaction. */
  answer: MessageReactionAnswer | null;
}

export interface MessageReactionRemoval {
  removed: boolean;
  /** True when the reaction had already answered its question: the answer stays. */
  answered: boolean;
}

/** Positive and negative reactions on an agent's replies over `days` days. */
export interface AgentFeedback {
  agent: string;
  up: number;
  down: number;
  days: number;
}

/** The reactions on up to 100 threads, in one request. Threads the caller cannot see are left out. */
export async function listMessageReactions(projectId: string, sessionIds: readonly string[]): Promise<MessageReactionGroup[]> {
  if (sessionIds.length === 0) return [];
  const query = new URLSearchParams({ session_ids: sessionIds.join(',') });
  const body = unwrap(await backendApi.get<{ reactions: MessageReactionGroup[] }>(`/workspaces/${projectId}/reactions${querySuffix(query)}`));
  return body.reactions;
}

/** Add a reaction to a message of the thread `sessionId`. Adding the same one twice is a no-op. */
export async function addMessageReaction(projectId: string, sessionId: string, input: MessageReactionInput): Promise<MessageReactionResult> {
  return unwrap(await backendApi.put<MessageReactionResult>(`/workspaces/${projectId}/sessions/${encodeURIComponent(sessionId)}/reactions`, input));
}

/** Remove a reaction. One that already answered its question leaves the answer in place. */
export async function removeMessageReaction(projectId: string, sessionId: string, input: MessageReactionInput): Promise<MessageReactionRemoval> {
  const query = new URLSearchParams({ message_key: input.message_key, emoji: input.emoji });
  return unwrap(
    await backendApi.delete<MessageReactionRemoval>(`/workspaces/${projectId}/sessions/${encodeURIComponent(sessionId)}/reactions${querySuffix(query)}`),
  );
}

/** 👍/👎 counts on an agent's replies in the last 30 days. */
export async function getAgentFeedback(projectId: string, agentName: string): Promise<AgentFeedback> {
  return unwrap(await backendApi.get<AgentFeedback>(`/workspaces/${projectId}/agents/${encodeURIComponent(agentName)}/feedback`));
}

/**
 * The key of an agent reply: `reply:` and its transcript message id (the
 * characters a key allows, at most 64). Each reply keeps its own reactions.
 */
export function replyMessageKey(messageId: string): string {
  const id = messageId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return `reply:${id || 'unknown'}`;
}

/**
 * The key of a person's message after the thread's first (`root`):
 * `message:` and its transcript message id, as `replyMessageKey` cleans it.
 */
export function threadMessageKey(messageId: string): string {
  const id = messageId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return `message:${id || 'unknown'}`;
}

/**
 * The options a tap can answer an ask with: those of a single single-choice
 * question, with its quorum. Null: the ask needs the full card (several
 * questions, multiple choice, a permission or an approval).
 */
export function tappableAskOptions(ask: Pick<SessionAsk, 'kind' | 'question'>): { options: string[]; quorum: number | null } | null {
  const questions = ask.kind === 'question' ? ask.question?.questions : undefined;
  const question = questions?.length === 1 ? questions[0] : undefined;
  if (!question || question.multiple || question.options.length === 0) return null;
  const quorum = typeof question.quorum === 'number' && question.quorum >= 2 ? question.quorum : null;
  return { options: question.options.map((option) => option.label), quorum };
}

export interface MessageReactionSummary {
  /** Plain reactions, in the order they were first added. */
  reactions: Array<{ emoji: string; count: number; mine: boolean; user_ids: string[] }>;
  /** Picks of a question's options: answers and votes. */
  picks: Array<{ option: string; count: number; mine: boolean; user_ids: string[] }>;
}

/** The reactions on one message of one thread, from a list of groups, as `viewerId` sees them. */
export function reactionsOn(groups: readonly MessageReactionGroup[], sessionId: string, messageKey: string, viewerId: string | null): MessageReactionSummary {
  const summary: MessageReactionSummary = { reactions: [], picks: [] };
  for (const group of groups) {
    if (group.session_id !== sessionId || group.message_key !== messageKey) continue;
    const mine = !!viewerId && group.user_ids.includes(viewerId);
    if (group.option === null) summary.reactions.push({ emoji: group.emoji, count: group.count, mine, user_ids: group.user_ids });
    else summary.picks.push({ option: group.option, count: group.count, mine, user_ids: group.user_ids });
  }
  return summary;
}
