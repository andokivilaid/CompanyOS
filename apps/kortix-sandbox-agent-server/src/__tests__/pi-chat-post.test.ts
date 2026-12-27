import { describe, expect, test } from 'bun:test'
import { chatPostGuard, chatPostNote, missingPost, personWaits } from '@/harness/pi/extensions/chat-post'
import { isHiddenNote } from '@/harness/pi/extensions/follow-through'

const user = (text: string) => ({ role: 'user', content: text })
const reply = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const call = (id: string, name: string, args: Record<string, unknown>) => ({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] })
const bash = (id: string, command: string) => call(id, 'bash', { command })
const result = (id: string, isError = false) => ({ role: 'toolResult', toolCallId: id, isError, content: [{ type: 'text', text: 'ok' }] })
const RESULT = 'The deck is ready: 8 slides on the spring kiln sale, exported as PDF and PPTX. Two photos still need a licence, so they are placeholders for now.'
const NOTICE = 'A background subagent you started has finished. This message is from the platform, not from the user.\nReport: done.'

describe('missingPost', () => {
  test('an answer written as text only is not a post', () => {
    expect(missingPost([user('Three priorities?'), reply('1. Message 2. Scope 3. Support')])).toBe('none')
    expect(missingPost([user('Three priorities?'), bash('c1', 'kortix board history'), result('c1'), reply('Here they are.')])).toBe('none')
  })

  test('a post ends the turn, also with a short sign-off after it, and under its older names', () => {
    for (const command of ["kortix board post 'Done.'", "cd /workspace && kortix chat send 'Done.'", "kortix board post - <<'EOF'\nDone.\nEOF"]) {
      expect(missingPost([user('Do it'), bash('c1', command), result('c1'), reply('Posted.')])).toBeNull()
    }
  })

  test('a refused post is no post', () => {
    expect(missingPost([user('Do it'), bash('c1', "kortix board post 'Done.'"), result('c1', true), reply('Posted.')])).toBe('none')
  })

  test('work after the last post with a result in the last text is missing; handing work off is not', () => {
    const start = [user('A deck, please'), bash('c1', "kortix board post 'Starting it.'"), result('c1')]
    expect(missingPost([...start, bash('c2', 'python build.py'), result('c2'), reply(RESULT)])).toBe('stale')
    expect(missingPost([...start, bash('c2', 'python build.py'), result('c2'), bash('c3', "kortix board post 'The deck is ready.' --file out/deck.pdf"), result('c3'), reply(RESULT)])).toBeNull()
    expect(missingPost([...start, call('c2', 'agent', { run_in_background: true }), result('c2'), reply(RESULT)])).toBeNull()
    // Any closing text after more work may be the result: the note says to end quietly when the post already holds it.
    expect(missingPost([...start, bash('c2', 'python build.py'), result('c2'), reply('Done: deck.pdf.')])).toBe('stale')
    expect(missingPost([...start, bash('c2', 'rm -rf tmp'), result('c2'), reply('')])).toBeNull()
  })

  test('each message needs its own post: one sent before a steered reply does not answer it', () => {
    expect(missingPost([user('A deck'), bash('c1', "kortix board post 'Starting it.'"), result('c1'), user('What is my name?'), reply('Alex.')])).toBe('none')
  })
})

describe('chatPostNote', () => {
  test('a person who waits gets a post; a platform notice may end silent', () => {
    expect(personWaits([user('Hi'), reply('Hello')])).toBe(true)
    expect(personWaits([user('Hi'), reply('Hello'), user(NOTICE), reply('ok')])).toBe(false)
    expect(chatPostNote('none', true)).toContain('Post now')
    expect(chatPostNote('none', false)).toContain('post nothing')
  })
})

describe('chatPostGuard extension', () => {
  type Handler = (event: unknown) => unknown
  type Out = { continue: boolean; entries: { type: string; customType: string; display: boolean; content: string }[] }
  const silent = [user('Three priorities?'), reply('1. Message 2. Scope 3. Support')]
  function load(applies = true) {
    const handlers = new Map<string, Handler>()
    const extension = chatPostGuard({ applies: () => applies })
    const factory = typeof extension === 'function' ? extension : extension.factory
    void factory({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never)
    const settle = (messages: unknown[], event: Record<string, unknown> = {}) =>
      handlers.get('agent_before_settle')!({ type: 'agent_before_settle', outcome: 'completed', continue: false, entries: [], context: { contextMessages: messages, canContinue: false }, ...event })
    return { handlers, settle }
  }

  test('goes back once per run with a hidden note, then lets it settle', async () => {
    const { handlers, settle } = load()
    const first = (await settle(silent)) as Out
    expect(first.continue).toBe(true)
    expect(first.entries[0]).toMatchObject({ type: 'custom_message', customType: 'kortix-chat-post', display: false })
    expect(isHiddenNote(first.entries[0]!)).toBe(true)
    expect(await settle(silent)).toBeUndefined()
    handlers.get('agent_settled')!({ type: 'agent_settled', aborted: false })
    expect(((await settle(silent)) as Out).continue).toBe(true)
  })

  test('leaves a stopped or failed run and a message from another session alone', async () => {
    expect(await load().settle(silent, { outcome: 'aborted' })).toBeUndefined()
    expect(await load().settle(silent, { outcome: 'error' })).toBeUndefined()
    expect(await load(false).settle(silent)).toBeUndefined()
  })

  test('waits while another guard continues the run, and still sends its note after it', async () => {
    const { settle } = load()
    expect(await settle(silent, { continue: true })).toBeUndefined()
    expect(((await settle(silent)) as Out).continue).toBe(true)
  })
})
