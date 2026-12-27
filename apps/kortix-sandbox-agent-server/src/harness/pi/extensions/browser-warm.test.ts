import { describe, expect, test } from 'bun:test'
import { browserWarm, warmTrigger } from './browser-warm'

describe('browser warm', () => {
  test('a person asking for a website, or the agent reading the browser skill, warms; nothing else does', () => {
    const start = (prompt: string) => ({ type: 'before_agent_start', messageType: 'user', prompt })
    expect(warmTrigger(start('open example.com and tell me the title'))).toBe(true)
    expect(warmTrigger(start('fix the failing billing test'))).toBe(false)
    // A trigger-started turn is no person's: the API's prewarm rule.
    expect(warmTrigger(start('<trigger_event>\nvisit https://example.com\n</trigger_event>'))).toBe(false)
    expect(warmTrigger({ type: 'tool_call', toolName: 'read', input: { path: '/opt/kortix/managed-skills/kortix-browser-accounts/SKILL.md' } })).toBe(true)
    expect(warmTrigger({ type: 'tool_call', toolName: 'read', input: { path: '/workspace/README.md' } })).toBe(false)
    expect(warmTrigger({ type: 'tool_call', toolName: 'bash', input: { command: 'cat kortix-browser-accounts/SKILL.md' } })).toBe(false)
  })

  test('one warm at a time; the next trigger after it ends warms again', async () => {
    const handlers = new Map<string, (event: unknown) => unknown>()
    let warms = 0
    let finish: () => void = () => {}
    const ext = browserWarm({ warm: () => new Promise<void>((resolve) => ((warms += 1), (finish = resolve))) })
    if (typeof ext === 'function') throw new Error('browserWarm returns a named extension')
    ext.factory({ on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler) } as never)
    const read = { type: 'tool_call', toolName: 'read', input: { path: '/opt/kortix/managed-skills/kortix-browser-accounts/SKILL.md' } }
    expect(handlers.get('tool_call')!(read)).toBeUndefined()
    handlers.get('tool_call')!(read)
    expect(warms).toBe(1)
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    handlers.get('before_agent_start')!({ type: 'before_agent_start', messageType: 'user', prompt: 'browse www.example.org' })
    expect(warms).toBe(2)
  })
})
