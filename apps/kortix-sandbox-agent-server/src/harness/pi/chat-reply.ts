/**
 * An agent's own reply in its chat, told apart from every other bash line.
 *
 * In a chat session the person sees only what the agent posts with
 * `kortix board post`. An agent whose rules ask before a command asked the
 * person before each of its own answers too, and a refusal lost the answer.
 * So a call that only answers, or only reads, that chat needs no approval
 * (runtime.ts `rootRule`). A `deny` still refuses it.
 *
 * The whole line must be that one command with literal text. Anything the
 * shell fills in or runs (`$NAME`, a backtick, `;`, `|`, `>`, an unquoted
 * heredoc), a file (`--file`) and another place to send to (`--host`,
 * `--workspace`, another agent's name) make it an ordinary command, and the
 * rules decide.
 */

const CHAT_COMMAND = /^kortix[ \t]+(?:board|chat)[ \t]+(post|send|history)(?=[ \t]|$)/
/** One quoted word the shell takes as it is written. A backslash at a line's end is not: the shell joins the lines. */
const LITERAL = /'[^']*'|"(?:[^"\\$`]|\\["\\$`])*"/g
/** Words apart from each other: a plain one, or a quoted one (`\0`) alone or as an option's value. */
const WORDS = /^(?:[ \t]+(?:(?:--[a-z]+=)?\0|[\w@%+=:,./-]+))*[ \t]*$/
const LITERAL_HEREDOC = /[ \t]+<<[ \t]*(['"])(\w+)\1[ \t]*$/
/** The options that keep the message in this chat; true: the next word is its value. */
const OPTIONS = new Map([['--artifact', true], ['--json', false], ['--limit', true], ['--before', true], ['--search', true], ['--thread', true]])

/** Whether a bash line only posts to, or reads, the agent's own chat. Pure. */
export function isChatReply(line: string): boolean {
  let command = line.trim()
  const newline = command.indexOf('\n')
  const heredoc = newline < 0 ? null : LITERAL_HEREDOC.exec(command.slice(0, newline))
  if (heredoc) {
    // The body ends at the first line that is the mark: nothing may follow it.
    const body = command.slice(newline + 1).split('\n')
    if (body.indexOf(heredoc[2]!) !== body.length - 1) return false
    command = command.slice(0, heredoc.index)
  }
  const head = CHAT_COMMAND.exec(command)
  if (!head) return false
  const words = command.slice(head[0].length).replace(LITERAL, (quoted) => (quoted.startsWith('--', 1) ? '$' : '\0'))
  if (!WORDS.test(words)) return false
  // `post` takes the message and `history` nothing: one word more names another agent.
  let plain = 0
  const list = words.trim().split(/[ \t]+/).filter(Boolean)
  for (let i = 0; i < list.length; i++) {
    const word = list[i]!
    if (!word.startsWith('-') || word === '-') {
      plain++
      continue
    }
    const takesValue = OPTIONS.get(word.split('=', 1)[0]!)
    if (takesValue === undefined) return false
    if (!takesValue || word.includes('=')) continue
    const value = list[++i]
    if (value === undefined || (value.startsWith('-') && value !== '-')) return false
  }
  return plain <= (head[1] === 'history' ? 0 : 1)
}
