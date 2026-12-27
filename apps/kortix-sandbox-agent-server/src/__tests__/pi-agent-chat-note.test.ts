import { describe, expect, test } from 'bun:test'
import { AGENT_CHAT_NOTE, AGENT_CHAT_NOTE_CONTEXT_KEY, AGENT_CHAT_NOTE_MAX, agentChatSection } from '@/harness/pi/agent-chat'
import { subagentContextFrom } from '@/harness/pi/cloud-subagent'

const NOTE = '## How you talk here\nThis is a one-to-one chat with one person. Answer them directly.'

describe('Bot chat note (kortix.agent.chat_note)', () => {
  test('the key matches the API contract', () => {
    expect(AGENT_CHAT_NOTE_CONTEXT_KEY).toBe('kortix.agent.chat_note')
    expect(AGENT_CHAT_NOTE_MAX).toBe(4_000)
  })

  test('subagentContextFrom reads the note, trimmed, next to the chat mark', () => {
    expect(subagentContextFrom(JSON.stringify({ 'kortix.agent_chat': true, [AGENT_CHAT_NOTE_CONTEXT_KEY]: `  ${NOTE}\n` }))).toEqual({
      depth: 0,
      agentChat: true,
      chatNote: NOTE,
    })
  })

  test('subagentContextFrom ignores a note that is empty or not a string', () => {
    expect(subagentContextFrom(JSON.stringify({ [AGENT_CHAT_NOTE_CONTEXT_KEY]: '   ' }))).toEqual({ depth: 0 })
    expect(subagentContextFrom(JSON.stringify({ [AGENT_CHAT_NOTE_CONTEXT_KEY]: 42 }))).toEqual({ depth: 0 })
    expect(subagentContextFrom(JSON.stringify({ [AGENT_CHAT_NOTE_CONTEXT_KEY]: { text: NOTE } }))).toEqual({ depth: 0 })
  })

  test('subagentContextFrom cuts a note past the limit', () => {
    const long = 'a'.repeat(AGENT_CHAT_NOTE_MAX + 500)
    expect(subagentContextFrom(JSON.stringify({ [AGENT_CHAT_NOTE_CONTEXT_KEY]: long })).chatNote).toHaveLength(AGENT_CHAT_NOTE_MAX)
  })

  test('the chat section is the note when present, and never AGENT_CHAT_NOTE with it', () => {
    expect(agentChatSection({ agentChat: true, chatNote: NOTE })).toBe(NOTE)
    expect(agentChatSection({ chatNote: NOTE })).toBe(NOTE)
  })

  test('without a note an agent chat thread keeps AGENT_CHAT_NOTE, and any other session gets none', () => {
    expect(agentChatSection({ agentChat: true })).toBe(AGENT_CHAT_NOTE)
    expect(agentChatSection({})).toBeNull()
    expect(agentChatSection({ agentChat: false, chatNote: '' })).toBeNull()
  })
})
