import { describe, expect, test } from 'bun:test'
import { ChatDrafts, commandSoFar, draftText, type ChatDraft } from '@/harness/pi/chat-draft'

/** What the reader sees after every character of `command`. Each step only adds to the one before. */
function steps(command: string): string[] {
  const seen: string[] = []
  for (let end = 1; end <= command.length; end++) {
    const text = draftText(command.slice(0, end))
    if (text !== null && text !== seen.at(-1)) seen.push(text)
  }
  return seen
}
function growsTo(command: string, whole: string) {
  const seen = steps(command)
  expect(seen.at(-1)).toBe(whole)
  for (let i = 1; i < seen.length; i++) expect(seen[i]!.startsWith(seen[i - 1]!)).toBe(true)
}

describe('commandSoFar', () => {
  test('reads the command out of arguments that are still arriving', () => {
    expect(commandSoFar('')).toBeNull()
    expect(commandSoFar('{"comm')).toBeNull()
    expect(commandSoFar('{"command": "kortix bo')).toBe('kortix bo')
    expect(commandSoFar('{"timeout":5,"command":"a\\nb \\"c\\" \\u00e9","x":1}')).toBe('a\nb "c" é')
  })

  test('holds back an escape that is not complete', () => {
    expect(commandSoFar('{"command":"a\\')).toBe('a')
    expect(commandSoFar('{"command":"a\\u00e')).toBe('a')
    // Half of a surrogate pair is half a character.
    expect(commandSoFar('{"command":"a\\ud83d')).toBe('a')
    expect(commandSoFar('{"command":"a\\ud83d\\ude00')).toBe('a😀')
  })
})

describe('draftText', () => {
  test('a heredoc shows line by line, and never its end mark', () => {
    growsTo("kortix board post - <<'EOF'\nHello there.\n\n- one\n- two\nEOF", 'Hello there.\n\n- one\n- two')
    growsTo("kortix board post - --file out/deck.pdf <<'EOF'\nThe deck.\nEOF\n", 'The deck.')
    growsTo("cat <<'EOF' | kortix board post - --artifact 3f1c\nThe page.\nEOF", 'The page.')
    growsTo("cd /workspace && kortix chat send - <<\"MSG\"\nEND is a word.\nMSG", 'END is a word.')
    growsTo("kortix board post \"$(cat <<'EOF'\nIt costs $5.\nEOF\n)\"", 'It costs $5.')
  })

  test('a quoted text shows as it is written', () => {
    growsTo("kortix board post 'It'\\''s ready.'", "It's ready.")
    growsTo('kortix board post --file a.pdf "Say \\"hi\\" now."', 'Say "hi" now.')
    growsTo("kortix board post --artifact=3f1c 'The deck.' --json", 'The deck.')
  })

  test('nothing before the text, and nothing that is no post', () => {
    for (const command of ['kortix board post', 'kortix board post -', "kortix board post - <<'EO", "kortix board post - <<'EOF'", 'kortix board history', 'echo kortix board post hi', 'ls -la']) {
      expect(draftText(command)).toBeNull()
    }
  })

  test('it stops where the shell fills something in itself', () => {
    growsTo('kortix board post "Total: $(wc -l < a) lines"', 'Total:')
    growsTo('kortix board post "Hi $NAME, hello"', 'Hi')
    growsTo('kortix board post - <<EOF\nHi $NAME\nEOF', 'Hi')
    growsTo('kortix board post "It costs $ 5."', 'It costs $ 5.')
    expect(steps('kortix board post - < note.md')).toEqual([])
  })

  test('a post behind other work waits for that work', () => {
    expect(draftText("python build.py && kortix board post 'Done.'")).toBeNull()
    expect(draftText("cat > a.txt <<'EOF'\nkortix board post 'x'\nEOF")).toBeNull()
  })
})

describe('ChatDrafts', () => {
  const call = (args: Record<string, unknown> = {}) => ({ role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: args }] })
  const update = (inner: Record<string, unknown>) => ({ type: 'message_update', message: call(), assistantMessageEvent: { contentIndex: 0, partial: call(), ...inner } }) as never

  function setup() {
    const out: ChatDraft[] = []
    const timers: Array<{ run: () => void; ms: number }> = []
    const drafts = new ChatDrafts((draft) => out.push(draft), {
      set: (run, ms) => timers.push({ run, ms }) as never,
      clear: () => void timers.splice(0),
    })
    return { out, drafts, tick: () => timers.splice(0).forEach((timer) => timer.run()) }
  }
  const COMMAND = "kortix board post - <<'EOF'\nHello there, friend.\nEOF"
  const json = JSON.stringify({ command: COMMAND })

  test('writes, then is sent once the command ran', () => {
    const { out, drafts, tick } = setup()
    drafts.handle(update({ type: 'toolcall_start' }))
    for (const char of json) drafts.handle(update({ type: 'toolcall_delta', delta: char }))
    expect(out).toHaveLength(1)
    tick()
    expect(out.at(-1)).toEqual({ draft_id: 'call_1', state: 'writing', text: 'Hello there, friend.' })
    drafts.handle(update({ type: 'toolcall_end', toolCall: { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: COMMAND } } }))
    drafts.handle({ type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: {}, isError: false } as never)
    expect(out.at(-1)).toEqual({ draft_id: 'call_1', state: 'sent', text: 'Hello there, friend.' })
    expect(out.filter((draft) => draft.state === 'sent')).toHaveLength(1)
  })

  test('a refused post and a stopped reply take the draft back', () => {
    for (const end of [
      { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: {}, isError: true },
      { type: 'message_end', message: { ...call(), stopReason: 'aborted' } },
      { type: 'agent_end', messages: [] },
    ]) {
      const { out, drafts } = setup()
      drafts.handle(update({ type: 'toolcall_start' }))
      drafts.handle(update({ type: 'toolcall_delta', delta: json }))
      drafts.handle(end as never)
      expect(out.at(-1)).toMatchObject({ draft_id: 'call_1', state: 'failed' })
    }
  })

  test('another command sends nothing', () => {
    const { out, drafts, tick } = setup()
    drafts.handle(update({ type: 'toolcall_start' }))
    drafts.handle(update({ type: 'toolcall_delta', delta: '{"command":"ls -la"}' }))
    tick()
    drafts.handle({ type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: {}, isError: false } as never)
    expect(out).toEqual([])
  })
})
