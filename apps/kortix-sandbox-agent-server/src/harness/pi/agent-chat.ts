/**
 * An agent's chat (flag `channels`): a person messages one agent in its own
 * chat, and each message is a thread whose reply is this session's answer.
 * The API marks such a session with `kortix.agent_chat` in its runtime_context
 * (apps/api `lib/agent-directory.ts`, `startsAgentChat`) from server-side state only; a
 * person cannot set a `kortix.` key. The runtime then adds
 * `AGENT_CHAT_NOTE` to the system prompt.
 *
 * A Kortix Bot chat (flag `kortix_bot`, v1) also carries its own note
 * (`kortix.agent.chat_note`): how the agent talks in a one-to-one chat. The
 * runtime adds that note in place of `AGENT_CHAT_NOTE`, after the agent's own
 * prompt, which it never replaces.
 */

/** `runtime_context` key: this session is a thread of a person's chat with an agent. */
export const AGENT_CHAT_CONTEXT_KEY = 'kortix.agent_chat'

/** In the system prompt of an agent chat thread: how the reply reads. */
export const AGENT_CHAT_NOTE =
  '## Your reply\n' +
  'A person messages you in their chat with you. Each message is a thread, and your final answer is the reply under it.\n' +
  '- Start with what you did and the result, in two or three plain sentences.\n' +
  '- When the work makes something longer than a short answer (research, a draft, a report, a plan), write it to a file, Markdown unless the person asked for another format, and attach it with `show` so the person can open it. Do not paste it into the reply.\n' +
  '- When you need a decision from the person, ask it with `question`, with the options as short answers.'


/**
 * `runtime_context` key: the platform's note for a Kortix Bot chat (v1): how
 * the agent talks in a one-to-one chat. The same value as
 * `AGENT_CHAT_NOTE_CONTEXT_KEY` in packages/api-contract/src/bots.ts; kortixd
 * keeps its own copy because the box image ships only the api-contract
 * subpaths listed in that package's `exports`, and `bots` is not one of them.
 * Only the API writes it.
 */
export const AGENT_CHAT_NOTE_CONTEXT_KEY = 'kortix.agent.chat_note'

/** Longest chat note the runtime uses (`AGENT_CHAT_NOTE_MAX` in api-contract bots.ts); a longer value is cut. */
export const AGENT_CHAT_NOTE_MAX = 4_000

/**
 * The chat section of a root session's system prompt, or null: the Bot chat
 * note when the API set one, else `AGENT_CHAT_NOTE` in an agent chat thread.
 * Never both: the Bot note already says how the reply reads.
 */
export function agentChatSection(context: { agentChat?: boolean; chatNote?: string }): string | null {
  if (context.chatNote) return context.chatNote
  return context.agentChat ? AGENT_CHAT_NOTE : null
}
