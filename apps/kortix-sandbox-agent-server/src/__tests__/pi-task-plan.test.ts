import { describe, expect, test } from 'bun:test'
import { PAUSED_NOTE, PLAN_FIRST_REFUSALS, SCHEDULE_RULE, directPlan, planFirstGate, planSteps, scheduleBody, scheduleReminder, taskPlan, updatePlan } from '@/harness/pi/extensions/task-plan'
import { setWakeUp } from '@/harness/pi/extensions/follow-through'
import { subagentContextFrom } from '@/harness/pi/cloud-subagent'

describe('update_plan', () => {
  test('keeps well-formed steps, trims titles and drops the rest', () => {
    expect(
      planSteps([
        { title: '  Install   the repo ', status: 'completed' },
        { title: 'Install the command', status: 'in_progress' },
        { title: '', status: 'pending' },
        { title: 'Run setup', status: 'started' },
        'Run setup',
        { title: 'Run the setup', status: 'pending' },
      ]),
    ).toEqual([
      { title: 'Install the repo', status: 'completed' },
      { title: 'Install the command', status: 'in_progress' },
      { title: 'Run the setup', status: 'pending' },
    ])
  })

  test('caps the plan at 12 steps and a title at 120 characters', () => {
    const steps = planSteps(Array.from({ length: 20 }, (_, i) => ({ title: `${'x'.repeat(200)}${i}`, status: 'pending' })))
    expect(steps).toHaveLength(12)
    expect(steps?.[0]?.title).toHaveLength(120)
  })

  test('refuses an empty or malformed plan before any call', async () => {
    expect(planSteps([])).toBeNull()
    expect(planSteps('Install the repo')).toBeNull()
    const result = await updatePlan(null, [])
    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('invalid')
  })

  test('without a control plane the plan is not saved', async () => {
    const result = await updatePlan(null, [{ title: 'Install the repo', status: 'in_progress' }])
    expect(result.ok).toBe(false)
    expect(result.error?.kind).toBe('failed')
  })

  test('only the boolean kortix.bot.task marks a Bot task', () => {
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1, 'kortix.bot.task': true })).botTask).toBe(true)
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1, 'kortix.bot.task': 'true' })).botTask).toBeUndefined()
    expect(subagentContextFrom(JSON.stringify({ 'kortix.subagent.depth': 1 })).botTask).toBeUndefined()
  })
})

describe('plan first', () => {
  test('refuses other tools until the task has tried update_plan, then lets every call through', () => {
    const gate = planFirstGate()
    expect(gate('bash')).toContain('update_plan')
    expect(gate('update_plan')).toBeNull()
    expect(gate('bash')).toBeNull()
    expect(gate('read')).toBeNull()
  })

  test('stops refusing after PLAN_FIRST_REFUSALS, so a task that never plans still works', () => {
    const gate = planFirstGate()
    for (let i = 0; i < PLAN_FIRST_REFUSALS; i += 1) expect(gate('bash')).not.toBeNull()
    expect(gate('bash')).toBeNull()
  })

  test('the extension adds the plan section to the system prompt and blocks the first other call', () => {
    const handlers = new Map<string, (event: never) => unknown>()
    const pi = { on: (name: string, fn: (event: never) => unknown) => handlers.set(name, fn), registerTool: () => {} }
    ;(taskPlan({ controlPlane: () => null }) as unknown as { factory: (api: unknown) => void }).factory(pi)
    const prompt = handlers.get('before_agent_start')!({ systemPrompt: 'base' } as never) as { systemPrompt: string }
    expect(prompt.systemPrompt.startsWith('base\n\n## Your plan')).toBe(true)
    expect(handlers.get('tool_call')!({ toolName: 'bash', input: {} } as never)).toMatchObject({ block: true })
    expect(handlers.get('tool_call')!({ toolName: 'update_plan', input: {} } as never)).toBeUndefined()
    expect(handlers.get('tool_call')!({ toolName: 'bash', input: {} } as never)).toBeUndefined()
  })
})

describe('schedule', () => {
  function extension(reminders: boolean, plane: Parameters<typeof scheduleReminder>[0] = null) {
    const handlers = new Map<string, (event: never) => unknown>()
    const tools: Array<{ name: string; execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<{ details: { ok: boolean } }> }> = []
    const pi = { on: (name: string, fn: (event: never) => unknown) => handlers.set(name, fn), registerTool: (tool: (typeof tools)[number]) => tools.push(tool) }
    ;(taskPlan({ controlPlane: () => plane, reminders }) as unknown as { factory: (api: unknown) => void }).factory(pi)
    handlers.get('session_start')!({} as never)
    const prompt = (handlers.get('before_agent_start')!({ systemPrompt: 'base' } as never) as { systemPrompt: string }).systemPrompt
    return { tools: tools.map((tool) => tool.name), prompt, tool: (name: string) => tools.find((tool) => tool.name === name)! }
  }

  test('registered with its rule only while reminders is on', () => {
    const on = extension(true)
    expect(on.tools).toEqual(['update_plan', 'schedule'])
    expect(on.prompt.endsWith(SCHEDULE_RULE)).toBe(true)
    expect(SCHEDULE_RULE).toContain("set the current step to 'Send the reminder'")
    expect(SCHEDULE_RULE).toContain('ONE line')
    expect(SCHEDULE_RULE).toContain('Never give a UTC clock time')
    const off = extension(false)
    expect(off.tools).toEqual(['update_plan'])
    expect(off.prompt).not.toContain('schedule')
  })

  test('the body: the note as the prompt and exactly one of in, at, every or cron', () => {
    expect(scheduleBody({ note: ' Remind them to call the vendor ', in: '30s' })).toEqual({ body: { prompt: 'Remind them to call the vendor', in: '30s' } })
    expect(scheduleBody({ note: 'Weekly list', cron: '0 15 * * 5', timezone: 'Europe/Berlin' })).toEqual({ body: { prompt: 'Weekly list', cron: '0 15 * * 5', timezone: 'Europe/Berlin' } })
    expect(scheduleBody({ in: '30s' })).toEqual({ error: expect.stringContaining('note') })
    expect(scheduleBody({ note: 'x' })).toEqual({ error: expect.stringContaining('exactly one') })
    expect(scheduleBody({ note: 'x', in: '30s', every: '1h' })).toEqual({ error: expect.stringContaining('exactly one') })
  })

  test("posts to the Bot's own reminder route and reports the next fire; a paused workspace and a refusal are results", async () => {
    const calls: Array<{ path: string; auth: string | null; body: unknown }> = []
    let refuse = false
    let paused = false
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        calls.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body: await req.json() })
        if (refuse) return Response.json({ error: 'every must be at least 5m' }, { status: 400 })
        return Response.json({ id: 'reminder.abc', next_fire_at: '2026-12-11T16:04:00.000Z', every: null, cron: null, scheduling: { paused, exempt: false } }, { status: 201 })
      },
    })
    try {
      const plane = { apiUrl: `http://127.0.0.1:${server.port}/v1`, projectId: 'p1', token: 'tok', sessionId: 's-task' }
      const ext = extension(true, plane)
      const done = (await ext.tool('schedule').execute('call-1', { note: 'Remind them to call the vendor', in: '30s' })).details as unknown as Awaited<ReturnType<typeof scheduleReminder>>
      // The Bot route: the session's own token, no `workspace.session.start`.
      expect(calls[0]).toEqual({ path: '/v1/workspaces/p1/sessions/s-task/chat-reminders', auth: 'Bearer tok', body: { prompt: 'Remind them to call the vendor', in: '30s' } })
      expect(done).toMatchObject({ ok: true, tool: 'schedule', card: { title: 'Reminder set', subtitle: 'At 2026-12-11T16:04:00.000Z' }, data: { reminder_id: 'reminder.abc', recurring: false } })
      expect((done.data as { paused?: boolean }).paused).toBeUndefined()
      // Triggers paused: the reminder is stored, and the task is told it does not fire.
      paused = true
      const held = await scheduleReminder(plane, { note: 'Remind them to call the vendor', in: '30s' })
      expect(held).toMatchObject({ ok: true, card: { title: 'Reminder saved, triggers paused' }, data: { reminder_id: 'reminder.abc', paused: true, note: PAUSED_NOTE } })
      expect(PAUSED_NOTE).toContain('Do not say it will fire')
      paused = false
      refuse = true
      const refused = await scheduleReminder(plane, { note: 'x', every: '1m' })
      expect(refused).toMatchObject({ ok: false, error: { kind: 'invalid', message: 'every must be at least 5m' } })
    } finally {
      server.stop(true)
    }
    expect(await scheduleReminder(null, { note: 'x', in: '1m' })).toMatchObject({ ok: false, error: { kind: 'failed' } })
  })

  test("a session that is no Bot chat is refused there: the tool sets the reminder on the session's general route", async () => {
    const paths: string[] = []
    let blocked = false
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname
        paths.push(path)
        if (path.endsWith('/chat-reminders') && blocked) return Response.json({ error: 'A workspace rule blocks this.', code: 'policy_block' }, { status: 403 })
        if (path.endsWith('/chat-reminders')) return Response.json({ error: 'This session is not an agent chat or one of its tasks.', code: 'bot_not_found' }, { status: 404 })
        return Response.json({ id: 'reminder.def', next_fire_at: '2026-12-11T16:04:00.000Z', every: null, cron: null }, { status: 201 })
      },
    })
    try {
      const plane = { apiUrl: `http://127.0.0.1:${server.port}/v1`, projectId: 'p1', token: 'tok', sessionId: 's-delegate' }
      expect(await scheduleReminder(plane, { note: 'Check the build', in: '10m' })).toMatchObject({ ok: true, card: { title: 'Reminder set' }, data: { reminder_id: 'reminder.def' } })
      expect(paths).toEqual(['/v1/workspaces/p1/sessions/s-delegate/chat-reminders', '/v1/workspaces/p1/sessions/s-delegate/reminders'])
      // A refusal that is not "no Bot chat" is the answer: no second call.
      blocked = true
      paths.length = 0
      expect(await scheduleReminder(plane, { note: 'Check the build', in: '10m' })).toMatchObject({ ok: false, error: { message: 'A workspace rule blocks this.' } })
      expect(paths).toEqual(['/v1/workspaces/p1/sessions/s-delegate/chat-reminders'])
    } finally {
      server.stop(true)
    }
  })

  test('a successful schedule call counts as a wake-up for follow-through; a failed one does not', () => {
    const call = { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'schedule', arguments: { note: 'x', in: '30s' } }] }
    expect(setWakeUp([{ role: 'user', content: 'remind me in 30 sec' }, call])).toBe(true)
    expect(setWakeUp([{ role: 'user', content: 'remind me in 30 sec' }, call, { role: 'toolResult', toolCallId: 't1', isError: true }])).toBe(false)
  })
})

describe('directPlan', () => {
  const plane = (status: number) => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json(status === 200 ? {} : { code: 'bot_not_found' }, { status }) })
    return { server, plane: { apiUrl: `http://127.0.0.1:${server.port}/v1`, projectId: 'p', token: 't', sessionId: 's' } }
  }
  const steps = [{ title: 'Read the notes', status: 'in_progress' }, { title: 'Write the brief', status: 'pending' }]

  test('asks for a plan for long work only, and never blocks another call', () => {
    const handlers = new Map<string, (event: never) => unknown>()
    const pi = { on: (name: string, fn: (event: never) => unknown) => handlers.set(name, fn), registerTool: () => {} }
    ;(directPlan({ controlPlane: () => null }) as unknown as { factory: (api: unknown) => void }).factory(pi)
    const prompt = handlers.get('before_agent_start')!({ systemPrompt: 'base' } as never) as { systemPrompt: string }
    expect(prompt.systemPrompt).toContain('write no plan')
    expect(handlers.has('tool_call')).toBe(false)
  })

  test('a session with no run to hold a plan is no failure; a task still says so', async () => {
    const missing = plane(404)
    try {
      expect((await updatePlan(missing.plane, steps, undefined, { stored: false })).ok).toBe(true)
      expect((await updatePlan(missing.plane, steps)).ok).toBe(false)
    } finally {
      await missing.server.stop(true)
    }
    const down = plane(500)
    try {
      expect((await updatePlan(down.plane, steps, undefined, { stored: false })).ok).toBe(false)
    } finally {
      await down.server.stop(true)
    }
  })
})
