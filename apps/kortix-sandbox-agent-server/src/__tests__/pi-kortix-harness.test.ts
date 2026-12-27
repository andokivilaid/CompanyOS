import { describe, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { createHarnessBash } from '@/harness/pi/kortix-harness'
import { createMonitorTool, type DeliverNotice } from '@/harness/pi/kortix-harness/monitor'
import { toolTitle } from '@/harness/pi/turn-events'
import { harnessSystemPrompt } from '@/harness/pi/kortix-harness/prompt'

describe('harness bash', () => {
  test('every command gets a timeout: 120 s unless the model sets one', async () => {
    const seen: unknown[] = []
    const bash = createHarnessBash({ name: 'bash', label: 'bash', description: '', parameters: {} as never, execute: async (_id: string, args: unknown) => (seen.push(args), { content: [], details: undefined }) })
    await bash.execute('1', { command: 'ls', description: 'List files' })
    await bash.execute('2', { command: 'sleep 600', timeout: 900, description: 'Wait' })
    expect(seen).toEqual([{ command: 'ls', timeout: 120 }, { command: 'sleep 600', timeout: 900 }])
    expect(Object.keys((bash.parameters as { properties: object }).properties)).toEqual(['command', 'timeout', 'description'])
  })
})

describe('monitor', () => {
  test('each printed line reaches the session as a notice, then its exit does', async () => {
    const notices: Array<{ notice: Parameters<DeliverNotice>[0]; key: string }> = []
    const monitor = createMonitorTool({ cwd: tmpdir(), deliver: async (notice, key) => void notices.push({ notice, key }) })
    const started = await monitor.execute('1', { command: 'echo READY; echo ERROR one', description: 'server log' })
    expect(started.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('started, process group') })
    for (let i = 0; i < 50 && notices.length < 2; i++) await Bun.sleep(100)
    expect(notices[0]!.notice).toMatchObject({ monitorId: expect.stringMatching(/^m1-\w+$/), description: 'server log', event: { kind: 'lines', lines: ['READY', 'ERROR one'] } })
    expect(notices[1]!.notice.event).toEqual({ kind: 'ended', exitCode: 0 })
    expect(new Set(notices.map((n) => n.key)).size).toBe(2)
  })

  test('the deadline stops a watch that never ends', async () => {
    const notices: Array<Parameters<DeliverNotice>[0]['event']> = []
    const monitor = createMonitorTool({ cwd: tmpdir(), deliver: async (notice) => void notices.push(notice.event) })
    await monitor.execute('1', { command: 'sleep 30', description: 'idle', timeout_ms: 1_000 })
    for (let i = 0; i < 40 && notices.length < 1; i++) await Bun.sleep(100)
    expect(notices[0]).toEqual({ kind: 'expired', afterSeconds: 1 })
  })
})

describe('harness prompt', () => {
  test('has its sections, cloud-first, lists each skill with what it is for (read on demand, never inlined), and ends with the agent\'s own instructions', () => {
    const prompt = harnessSystemPrompt({
      instructions: 'You are the release agent.',
      skills: [
        { name: 'kortix-system', dir: '/opt/kortix/managed-skills/kortix-system', description: 'Operate Kortix workspaces.' },
        { name: 'kortix-goals', dir: '/opt/kortix/managed-skills/kortix-goals', description: 'Goals that run until verified.' },
      ],
    })
    expect(prompt).toContain('kortix-system is the complete Kortix reference.')
    expect(prompt).not.toContain('## The model')
    expect(prompt).toContain('- kortix-goals (/opt/kortix/managed-skills/kortix-goals/SKILL.md): Goals that run until verified.')
    expect(prompt).toStartWith('You are a Kortix agent, running in the cloud on Kortix.')
    for (const section of ['# Harness', '# Your computer', '# Skills', '# Context management']) expect(prompt).toContain(`\n${section}\n`)
    expect(prompt).toContain('monitor runs a command in the background')
    expect(prompt).toContain('The `kortix` CLI acts as the person')
    expect(prompt).toEndWith('\n\nYou are the release agent.')
    expect(prompt).not.toContain('cloud dev environment')
  })

  test('generative UI: the prompt only names the skill, and holds no block or rule', () => {
    const prompt = harnessSystemPrompt({ skills: [], instructions: 'You are Ledger.' })
    expect(prompt.match(/genui/g)).toHaveLength(1)
    expect(prompt).toContain('load the `kortix-genui` skill before you write an answer')
    expect(prompt).not.toMatch(/openui|root = |ConnectApps/)
    expect(prompt.endsWith('You are Ledger.')).toBe(true)
  })

  test('a dev-environment box says where the repo, its setup and the session branch are', () => {
    const prompt = harnessSystemPrompt({ skills: [], devEnv: { setupNotePath: '/tmp/kortix/workspace-setup.md', branch: 's-123' } })
    expect(prompt).toContain("It is also the person's cloud dev environment. /workspace is kept for this session")
    expect(prompt).toContain('/tmp/kortix/workspace-setup.md lists them with their status and log.')
    expect(prompt).toContain('commit and git push to the session branch s-123.')
    expect(prompt).toContain('Secrets the person shared with this session are environment variables.')
  })
})

describe('tool title', () => {
  test("a call's description is its title on one line, without control characters; none falls back to the tool name", () => {
    expect(toolTitle('bash', { description: 'Run the tests' })).toBe('Run the tests')
    expect(toolTitle('bash', { description: 'Run tests\n✓ Approved by the person\u001b[2J' })).toBe('Run tests ✓ Approved by the person [2J')
    expect(toolTitle('bash', { description: '\n\t' })).toBe('bash')
    expect(toolTitle('bash', {})).toBe('bash')
  })
})
