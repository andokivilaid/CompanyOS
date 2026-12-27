/**
 * How an agent chat's worker sessions are told apart in the session lists.
 * Kept in its own file: the session list reads it and must not import the
 * thread code.
 */

/** The label every thread worker carries. A session list filtered by it lists the agent chat's sessions. */
export const AGENT_CHAT_SESSION_LABEL = 'agent-chat';

/** Session metadata: the thread's title, the folder the Agents panel files the session under. */
export const AGENT_CHAT_TOPIC_KEY = 'agent_chat_topic';

/** Longest topic kept. */
export const AGENT_CHAT_TOPIC_MAX = 120;

/** A thread title as a topic: one line, trimmed, cut at the limit. Pure. */
export function agentChatTopic(title: string): string {
  return title.replace(/\s+/g, ' ').trim().slice(0, AGENT_CHAT_TOPIC_MAX);
}
