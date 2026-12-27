/**
 * Chat post guard: a chat session never ends a turn the person heard nothing
 * of. A person in a one-to-one chat sees only what the agent posts with
 * `kortix board post`; the text of the turn stays in the session. A model
 * that ends with its answer as text only goes back once, with a hidden note,
 * in the same turn, and posts it.
 *
 * Two endings go back:
 *
 * - `none`: the run posted nothing;
 * - `stale`: the run posted ("Starting it."), then worked on, and its last
 *   closing text may hold a result the person does not have.
 *
 * The mechanism is `follow-through.ts`'s: pi's `agent_before_settle` with
 * `continue: true`, at most once per run, so the guard can never loop. It
 * runs after the other settle guards and waits while one of them continues
 * the run. Registered by runtime.ts `settleGuardExtensions` for a session with a
 * chat note (`kortix.agent.chat_note`).
 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'

export const CHAT_POST_NOTE_TYPE = 'kortix-chat-post'

type Block = { type: string; id?: string; text?: string; name?: string; arguments?: Record<string, unknown> }
type Message = { role: string; content?: string | Block[]; toolCallId?: string; isError?: boolean }

/** `kortix board post …`, and its older names `kortix chat post|send`. */
const POST_COMMAND = /\bkortix\s+(?:board|chat)\s+(?:post|send)\b/
/** Calls after a post that make nothing new: other board commands, and work handed to a session that reports back. */
const BOARD_COMMAND = /\bkortix\s+(?:board|chat)\s/
const HANDS_OFF = new Set(['agent', 'task', 'workflow', 'send_message', 'question', 'kortix_schedules'])

/** In every notice apps/api writes into a session (a background session's report, a monitor, a merged change): nobody waits for its answer. */
const PLATFORM_NOTICE = 'This message is from the platform, not from the user.'

/** What the person is missing when this run ends now; null: nothing. */
export type MissingPost = 'none' | 'stale'

const blocks = (message: Message): Block[] =>
  typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : []

const callText = (block: Block): string => {
  const args = block.arguments ?? {}
  return typeof args.command === 'string' ? args.command : JSON.stringify(args)
}

/** Where the current run starts: after the last user message. */
function runStart(messages: readonly Message[]): number {
  let start = messages.length
  while (start > 0 && messages[start - 1]!.role !== 'user') start--
  return start
}

/** The person waits for an answer to this run: its message is theirs (or a reminder they set), not a platform notice. Pure. */
export function personWaits(messages: readonly Message[]): boolean {
  const prompt = messages[runStart(messages) - 1]
  return !prompt || !blocks(prompt).some((block) => block.text?.includes(PLATFORM_NOTICE))
}

/** What the current run leaves unposted. Pure. */
export function missingPost(messages: readonly Message[]): MissingPost | null {
  const run = messages.slice(runStart(messages))
  const failed = new Set(run.filter((message) => message.role === 'toolResult' && message.isError).map((message) => message.toolCallId))
  let posted = false
  let workedSince = false
  for (const block of run.filter((message) => message.role === 'assistant').flatMap(blocks)) {
    if (block.type !== 'toolCall') continue
    const text = callText(block)
    if (POST_COMMAND.test(text)) {
      if (block.id && failed.has(block.id)) continue
      posted = true
      workedSince = false
    } else if (!BOARD_COMMAND.test(text) && !HANDS_OFF.has(block.name ?? '')) workedSince = true
  }
  if (!posted) return 'none'
  const last = run[run.length - 1]
  const closing = last?.role === 'assistant' ? blocks(last).map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('').trim() : ''
  return workedSince && closing ? 'stale' : null
}

/** The hidden note the model reads before it may end the turn. `asked`: the person waits for an answer ({@link personWaits}). Pure. */
export function chatPostNote(missing: MissingPost, asked: boolean): string {
  return [
    missing === 'none'
      ? '[chat-post] Your turn is ending and you posted nothing: the text you write here never reaches the person, only `kortix board post` does.'
      : '[chat-post] You worked on after your last post: the text you write here never reaches the person. If your last post already holds the result, end the turn with no text.',
    asked
      ? (missing === 'stale' ? 'Otherwise post' : 'Post') + ' now, one message written for them: what you made or found, with the deliverable (`--file`, `--artifact`) or one ```openui block when that shows it better. Not a copy of your notes, and nothing about this note.'
      : 'When this turn finished something, failed, or needs the person: post it now, one message written for them, with the deliverable (`--file`, `--artifact`). When nothing changed for them, post nothing.',
    'Then end the turn with no text.',
  ].join('\n')
}

export interface ChatPostGuardOptions {
  /** False for a turn the guard leaves alone (a message from another session). */
  applies: () => boolean
  /** Called with each note sent, for the log. */
  onNudge?: (missing: MissingPost) => void
}

export function chatPostGuard(options: ChatPostGuardOptions): InlineExtension {
  return {
    name: CHAT_POST_NOTE_TYPE,
    hidden: true,
    factory: (pi) => {
      let nudged = false
      pi.on('agent_settled', () => {
        nudged = false
      })
      pi.on('agent_before_settle', async (event) => {
        // Another guard already continues the run: look again when it settles.
        if (nudged || event.continue || event.outcome !== 'completed' || !options.applies()) return undefined
        const messages = event.context.contextMessages as Message[]
        const missing = missingPost(messages)
        if (!missing) return undefined
        nudged = true
        options.onNudge?.(missing)
        // pi replaces the entries with each hook's result: keep what an earlier hook added.
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: CHAT_POST_NOTE_TYPE, content: chatPostNote(missing, personWaits(messages)), display: false }], continue: true }
      })
    },
  }
}
