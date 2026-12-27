import { describe, expect, test } from 'bun:test'
import { isHiddenNote } from '@/harness/pi/extensions/follow-through'
import { endedWithoutReply, replyGuard } from '@/harness/pi/extensions/reply-guard'

const user = (text: string) => ({ role: 'user', content: text })
const reply = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const thought = (text: string) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: text }] })
const bash = (command: string) => ({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command } }] })
const result = (text: string) => ({ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text }] })

// QualiLoop on dev, 2026-11-30: DeepSeek V4.1 Flash ended two turns with 6,000-8,000 characters of
// reasoning and no text. The person got an empty reply.
const silentRun = [
  user('Which connections would you set up, and what access would each sign-in request?'),
  bash('kortix connectors show slack --json'),
  result('{"scopes":["channels:read"]}'),
  thought('Now I have the Slack scope list. I list exactly what is in it.'),
]

describe('endedWithoutReply', () => {
  test('a run whose last message is reasoning only, after a tool call, ended without a reply', () => {
    expect(endedWithoutReply(silentRun)).toBe(true)
  })

  test('a run whose last message has text, or that is still calling tools, did not', () => {
    expect(endedWithoutReply([...silentRun.slice(0, 3), reply('Slack asks for channels:read.')])).toBe(false)
    expect(endedWithoutReply([...silentRun.slice(0, 3), { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Done.' }] }])).toBe(false)
    expect(endedWithoutReply(silentRun.slice(0, 2))).toBe(false)
  })

  // The follow-through note allows an empty answer to it ("reply with nothing when nothing comes
  // back"): the note is a `custom` message inside the run, after the reply the person already has.
  test('a run that already replied may end silent after a hidden note', () => {
    const note = { role: 'custom', customType: 'kortix-follow-through', content: '[follow-through] …', display: false }
    expect(endedWithoutReply([user('pay it'), reply('✅ Paid.'), note, thought('Nothing comes back. Reply with nothing.')])).toBe(false)
  })

  test('only the current run counts: a reply to an earlier message is not this one', () => {
    expect(endedWithoutReply([user('hi'), reply('Hello.'), user('and now?'), thought('…')])).toBe(true)
  })
})

describe('replyGuard extension', () => {
  type Handler = (event: unknown) => unknown
  function load(applies = true) {
    const handlers = new Map<string, Handler>()
    const extension = replyGuard({ applies: () => applies })
    const factory = typeof extension === 'function' ? extension : extension.factory
    void factory({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never)
    const settle = (messages: unknown[], outcome = 'completed') =>
      handlers.get('agent_before_settle')!({ type: 'agent_before_settle', outcome, continue: false, entries: [], context: { contextMessages: messages, canContinue: false } })
    return { handlers, settle }
  }

  test('continues once with a hidden note the session log leaves out, then lets the run settle', async () => {
    const { handlers, settle } = load()
    const first = (await settle(silentRun)) as { continue: boolean; entries: { type: string; customType: string; display: boolean; content: string }[] }
    expect(first.continue).toBe(true)
    expect(first.entries[0]).toMatchObject({ type: 'custom_message', customType: 'kortix-reply', display: false })
    expect(first.entries[0]!.content).toContain('no reply')
    expect(isHiddenNote(first.entries[0]!)).toBe(true)
    expect(await settle(silentRun)).toBeUndefined()
    handlers.get('agent_settled')!({ type: 'agent_settled', aborted: false })
    expect(((await settle(silentRun)) as { continue: boolean }).continue).toBe(true)
  })

  test('leaves a run with a reply, a stopped or failed run, and a turn it does not apply to alone', async () => {
    expect(await load().settle([...silentRun, reply('Slack asks for channels:read.')])).toBeUndefined()
    expect(await load().settle(silentRun, 'aborted')).toBeUndefined()
    expect(await load(false).settle(silentRun)).toBeUndefined()
  })

  test("keeps the entries an earlier settle hook added (pi replaces the list with each hook's result)", async () => {
    const { handlers } = load()
    const earlier = { type: 'custom_message', customType: 'kortix-goal', content: '[goal] …', display: false }
    const out = (await handlers.get('agent_before_settle')!({ type: 'agent_before_settle', outcome: 'completed', continue: true, entries: [earlier], context: { contextMessages: silentRun, canContinue: false } })) as { entries: { customType: string }[] }
    expect(out.entries.map((entry) => entry.customType)).toEqual(['kortix-goal', 'kortix-reply'])
  })
})
