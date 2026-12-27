/**
 * Reply guard: a run never settles without a reply. A model can end its turn
 * with reasoning only, no text and no tool call: the person sees the turn end
 * and gets nothing. QualiLoop on dev, 2026-11-30: DeepSeek V4.1 Flash did so
 * twice after 6,000-8,000 characters of reasoning, and both test replies were
 * empty.
 *
 * pi's `agent_before_settle` with `continue: true` runs one more model
 * request with a hidden note (the same mechanism as `follow-through.ts`). The
 * note goes out at most once per run, so the guard can never loop.
 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'

export const REPLY_NOTE_TYPE = 'kortix-reply'

type Block = { type: string; text?: string; [key: string]: unknown }
type Message = { role: string; content?: string | Block[] }

const REPLY_NOTE = [
  '[reply] Your turn ended with no reply: your last message has no text for the person.',
  'Write your reply now: what you did, what you found, and what they need to do next.',
  'Run a tool only when the reply needs it.',
].join('\n')

const hasText = (message: Message) =>
  typeof message.content === 'string' ? Boolean(message.content.trim()) : (message.content ?? []).some((block) => block.type === 'text' && block.text?.trim())

/**
 * True when the current run (everything after the last user message) ends with a model message that
 * holds neither text nor a tool call, and no model message of the run had text. A run that already
 * replied may end silent: the follow-through note allows an empty answer to it.
 */
export function endedWithoutReply(messages: readonly Message[]): boolean {
  let start = messages.length
  while (start > 0 && messages[start - 1]!.role !== 'user') start--
  const run = messages.slice(start).filter((message) => message.role === 'assistant')
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'assistant' || run.some(hasText)) return false
  return typeof last.content === 'string' || !(last.content ?? []).some((block) => block.type === 'toolCall')
}

export interface ReplyGuardOptions {
  /** False for a turn the guard leaves alone. */
  applies: () => boolean
  /** Called with each note sent, for the log. */
  onNudge?: () => void
}

export function replyGuard(options: ReplyGuardOptions): InlineExtension {
  return {
    name: REPLY_NOTE_TYPE,
    hidden: true,
    factory: (pi) => {
      let nudged = false
      pi.on('agent_settled', () => {
        nudged = false
      })
      pi.on('agent_before_settle', async (event) => {
        if (nudged || event.outcome !== 'completed' || !options.applies()) return undefined
        if (!endedWithoutReply(event.context.contextMessages as Message[])) return undefined
        nudged = true
        options.onNudge?.()
        // pi replaces the entries with each hook's result: keep what an earlier hook added.
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: REPLY_NOTE_TYPE, content: REPLY_NOTE, display: false }], continue: true }
      })
    },
  }
}
