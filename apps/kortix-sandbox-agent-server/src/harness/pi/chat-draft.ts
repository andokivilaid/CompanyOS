/**
 * The agent's chat message while the model still writes it.
 *
 * In a chat session the person sees only what the agent posts with
 * `kortix board post`. That text is an argument of a `bash` call, so without
 * this it reaches them in one piece, after the model wrote the whole call and
 * the command ran. The daemon reads the text out of the call as it arrives and
 * publishes it on the event stream (`kortix.chat.draft`, `ChatDraft`), never in
 * the transcript: the chat draws it word by word until the stored message
 * takes its place.
 *
 * A draft is always the start of the text the person will get. So only a call
 * whose first command is the post has one, and it stops growing where the shell
 * fills in something itself (`$NAME`, a backtick). Every other post has no
 * draft and shows when it lands.
 */
import type { AgentEvent } from '@earendil-works/pi-agent-core'

/** The frame's type on the event stream. */
export const CHAT_DRAFT_EVENT = 'kortix.chat.draft'

export interface ChatDraft {
  /** The tool call that posts it: one id for the whole life of the draft. */
  draft_id: string
  /**
   * - `writing`: the model writes it;
   * - `sent`: the command ran, so the stored message is there to read;
   * - `failed`: it was never posted (the command failed, the reply stopped).
   */
  state: 'writing' | 'sent' | 'failed'
  /** The whole text so far, never a piece of it: a reader that joins late, or misses a frame, needs no other one. */
  text: string
}

/**
 * The `command` of a `bash` call, from arguments that may still be arriving.
 * Null before it starts. An escape that is not complete is held back. Pure.
 */
export function commandSoFar(json: string): string | null {
  const start = /(?<!\\)"command"\s*:\s*"/.exec(json)
  if (!start) return null
  const from = start.index + start[0].length
  let end = from
  while (end < json.length && json[end] !== '"') {
    if (json[end] !== '\\') {
      end += 1
      continue
    }
    const size = json[end + 1] === 'u' ? 6 : 2
    if (end + size > json.length) break
    end += size
  }
  // A high surrogate waits for its other half.
  const body = json.slice(from, end).replace(/\\u[dD][89abAB][0-9a-fA-F]{2}$/, '')
  try {
    // Some models write a line break inside the string as it is: JSON wants it escaped.
    return JSON.parse(`"${body.replace(/[\u0000-\u001f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`) as string
  } catch {
    return null
  }
}

/** The post, as the first command of the call: after a `cd` at most, or fed by a heredoc through `cat`. */
const POST = /^\s*(?:cd\s+[^\s;&|]+\s*&&\s*)?(?:cat\s+<<-?\s*(['"]?)\w+\1\s*\|\s*)?kortix\s+(?:board|chat)\s+(?:post|send)(?=\s)/
const HEREDOC = /<<(-?)\s*(?:'(\w+)'|"(\w+)"|(\w+))/
/** The options of `kortix board post` that take a value (`apps/cli/src/commands/chat.ts`). */
const VALUE_OPTIONS = new Set(['--file', '--artifact', '--project', '--workspace', '--host'])

/**
 * The message a `bash` command posts, as far as it is written; null while
 * there is none, and for a command that has no draft (see the module note).
 * A longer command never takes back what a shorter one showed. Pure.
 */
export function draftText(command: string): string | null {
  const post = POST.exec(command)
  if (!post) return null
  let at = post[0].length
  const newline = command.indexOf('\n', at)
  for (;;) {
    while (command[at] === ' ' || command[at] === '\t' || command.startsWith('\\\n', at)) at += command[at] === '\\' ? 2 : 1
    const rest = command.slice(at)
    if (rest === '' || rest[0] === '\n') return null
    if (/^-(?=\s)/.test(rest) || /^"\$\(cat\s+<</.test(rest)) return newline < 0 ? null : heredocText(command.slice(0, newline), command.slice(newline + 1))
    const option = /^(--[a-z]+)(=?)/.exec(rest)
    if (option) {
      const word = shellWord(command, at + option[0].length)
      if (!word.closed) return null
      at = word.end
      if (!option[2] && VALUE_OPTIONS.has(option[1]!)) {
        while (command[at] === ' ' || command[at] === '\t') at += 1
        const value = shellWord(command, at)
        if (!value.closed) return null
        at = value.end
      }
      continue
    }
    // An unquoted text is one word at most, or a redirection: it shows when it lands.
    if (rest[0] !== "'" && rest[0] !== '"') return null
    return shellWord(command, at).text.trim() || null
  }
}

/** The body under a line that opens a heredoc. `body` starts on the line after it. */
function heredocText(line: string, body: string): string | null {
  const open = HEREDOC.exec(line)
  if (!open) return null
  const mark = (open[2] ?? open[3] ?? open[4])!
  const strip = (row: string) => (open[1] ? row.replace(/^\t+/, '') : row)
  const rows = body.split('\n').map(strip)
  const end = rows.indexOf(mark)
  if (end >= 0) rows.length = end
  // The last row may be the first letters of the end mark.
  else if (mark.startsWith(rows.at(-1)!)) rows.pop()
  const text = rows.join('\n')
  // Without quotes round its mark, the shell fills in what the body names.
  return (open[4] ? text.split(/[$`\\]/, 1)[0]! : text).trim() || null
}

/**
 * The shell word at `from`: what the program gets, where it ends, and whether
 * the shell reads it as finished. It stops at the first part the shell fills in.
 */
function shellWord(source: string, from: number): { text: string; end: number; closed: boolean } {
  let text = ''
  let at = from
  while (at < source.length) {
    const char = source[at]!
    if (char === "'") {
      const close = source.indexOf("'", at + 1)
      if (close < 0) return { text: text + source.slice(at + 1), end: source.length, closed: false }
      text += source.slice(at + 1, close)
      at = close + 1
    } else if (char === '"') {
      at += 1
      while (at < source.length && source[at] !== '"') {
        const next = source[at + 1]
        if (source[at] === '`') return { text, end: at, closed: false }
        // `$` at the end may still become `$NAME`.
        if (source[at] === '$' && (next === undefined || /[\w({@*#?!$-]/.test(next))) return { text, end: at, closed: false }
        if (source[at] === '\\') {
          if (next === undefined) return { text, end: at, closed: false }
          text += next === '\n' ? '' : '$`"\\'.includes(next) ? next : `\\${next}`
          at += 2
        } else {
          text += source[at]
          at += 1
        }
      }
      if (at >= source.length) return { text, end: at, closed: false }
      at += 1
    } else if (char === '\\') {
      if (at + 1 >= source.length) return { text, end: at, closed: false }
      text += source[at + 1]
      at += 2
    } else if (/[\s;&|<>()]/.test(char)) return { text, end: at, closed: true }
    else {
      text += char
      at += 1
    }
  }
  return { text, end: at, closed: false }
}

/** The least time between two frames of one draft (ms). */
const FRAME_MS = 80
/** A long text waits longer between frames: each one carries it whole. */
const CHARS_PER_MS = 25

interface Timers {
  set: (run: () => void, ms: number) => ReturnType<typeof setTimeout>
  clear: (timer: ReturnType<typeof setTimeout>) => void
}

interface Call {
  id: string
  json: string
  text: string | null
  shown: string | null
}

/** Follows one agent's events and publishes the draft of each post it writes. */
export class ChatDrafts {
  /** The calls of the message being written, by their place in it. */
  private writing = new Map<number, Call>()
  /** Drafts on screen whose command has not finished. */
  private readonly open = new Map<string, Call>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly publish: (draft: ChatDraft) => void,
    private readonly timers: Timers = { set: setTimeout, clear: clearTimeout },
  ) {}

  handle(event: AgentEvent): void {
    if (event.type === 'message_update') return this.update(event.assistantMessageEvent)
    if (event.type === 'tool_execution_end') return this.close(event.toolCallId, event.isError ? 'failed' : 'sent')
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      this.writing.clear()
      // Its calls never run.
      if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') this.closeAll()
    }
    if (event.type === 'agent_end') this.closeAll()
  }

  private update(inner: Extract<AgentEvent, { type: 'message_update' }>['assistantMessageEvent']): void {
    if (inner.type !== 'toolcall_start' && inner.type !== 'toolcall_delta' && inner.type !== 'toolcall_end') return
    const block = inner.type === 'toolcall_end' ? inner.toolCall : inner.partial.content[inner.contentIndex]
    if (block?.type !== 'toolCall' || block.name !== 'bash') return
    let call = this.writing.get(inner.contentIndex)
    if (!call) {
      call = { id: block.id, json: '', text: null, shown: null }
      this.writing.set(inner.contentIndex, call)
    }
    if (inner.type === 'toolcall_delta') call.json += inner.delta
    const whole = inner.type === 'toolcall_end' && typeof block.arguments?.command === 'string' ? block.arguments.command : null
    const command = whole ?? commandSoFar(call.json)
    call.text = (command === null ? null : draftText(command)) ?? call.text
    if (whole !== null) return this.flush()
    if (call.text !== call.shown && !this.timer) {
      this.flush()
      this.timer = this.timers.set(() => {
        this.timer = null
        this.flush()
      }, Math.max(FRAME_MS, (call.text?.length ?? 0) / CHARS_PER_MS))
    }
  }

  private flush(): void {
    for (const call of this.writing.values()) {
      if (call.text === null || call.text === call.shown) continue
      call.shown = call.text
      this.open.set(call.id, call)
      this.publish({ draft_id: call.id, state: 'writing', text: call.text })
    }
  }

  private close(id: string, state: 'sent' | 'failed'): void {
    const call = this.open.get(id)
    if (!call) return
    this.open.delete(id)
    this.publish({ draft_id: id, state, text: call.text ?? '' })
  }

  private closeAll(): void {
    if (this.timer) this.timers.clear(this.timer)
    this.timer = null
    this.writing.clear()
    for (const id of [...this.open.keys()]) this.close(id, 'failed')
  }
}
