/**
 * A Kortix Bot task's plan: `update_plan`. A session a Bot starts
 * (`kortix.bot.task` in its runtime context, set only by the API) keeps the
 * steps of its work current, and the Bot's chat and task bar show each step
 * with its state while the task runs:
 *
 * | Tool | Call |
 * | --- | --- |
 * | `update_plan` | `PUT /v1/workspaces/:id/sessions/:self/plan` (`BotRunPlanBody`) → `200 BotRun` |
 *
 * The plan comes first: the system prompt says so every turn (`TASK_PLAN_SECTION`),
 * and a task's first other tool call is refused with the reason until it has tried
 * `update_plan` (at most `PLAN_FIRST_REFUSALS` times, so a task never stalls on it).
 *
 * Every call sends the whole list and replaces the last one, so a lost or
 * repeated call never leaves a half-written plan. The API takes the call only
 * from this session's own token, and only while the session is a Bot's task.
 *
 * With the project's `reminders` flag on, the task also gets `schedule`: a task that names a time
 * ("remind me in 30 sec", "every Friday 3 pm") sets a reminder on its own session, which re-opens the
 * task when it fires:
 *
 * | Tool | Call |
 * | --- | --- |
 * | `schedule` | `POST /v1/workspaces/:id/sessions/:self/chat-reminders` (`{ prompt, in | at | every | cron, timezone? }`) → `201` reminder |
 *
 * `chat-reminders` is the Bot's own reminder route: it takes the session's own token and no
 * `workspace.session.start`, so a Bot with a short `kortix_permissions` list still sets it.
 * A session that is no Bot chat or task gets `403 bot_forbidden` or `404 bot_not_found` there and
 * the tool then calls `…/sessions/:self/reminders`, as before. Every other refusal is returned.
 * A workspace whose triggers are paused stores the reminder and answers `scheduling.paused`:
 * the tool says so, and the task never claims the reminder will fire.
 *
 * Work the agent does itself for a person (an agent chat, a session page; flag `kortix_v2_ux`) gets
 * the same tool with softer rules (`directPlan`): a plan only for work of three or more steps, never
 * a refused call, no `schedule`. The API stores the plan of an agent chat's worker; a plain session
 * has no run to hold one, and its page reads the plan from the call in the transcript.
 *
 * Registered with a control plane only (runtime.ts `multiAgentExtensions`).
 */
import type { ExtensionAPI, InlineExtension } from '@earendil-works/pi-coding-agent'
import type { KortixCardRow } from '@kortix/api-contract/kortix-tool-card'
import { BOT_RUN_STEP_TITLE_MAX, BOT_RUN_STEPS_MAX, type BotRunPlanBody, type BotRunStep, type BotRunStepStatus } from '@kortix/api-contract/multi-agent'
import { Type } from 'typebox'
import { apiErrorMessage, callApi, errorKind, failure, sessionPath, toolReturn, type ControlPlane, type MultiAgentToolResult } from './control-plane'

export const TASK_PLAN_TOOL = 'update_plan' as const
export const SCHEDULE_TOOL = 'schedule' as const

const parameters = Type.Object({
  steps: Type.Array(
    Type.Object({
      title: Type.String({ description: 'Short and verb-first, in words the person who asked understands, e.g. "Install the repo".' }),
      status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')], { description: 'pending: not started. in_progress: the step you work on now. completed: done.' }),
    }),
    { description: `The whole plan, in order, 2 to ${BOT_RUN_STEPS_MAX} steps. It replaces the last one.` },
  ),
})

const DESCRIPTION =
  'You work on a task for a Kortix agent. The people who asked watch your plan live, step by step. ' +
  'Before your first action, call update_plan with the 2-7 steps you will take, in order, each a short verb-first phrase a non-engineer understands ' +
  '("Install the repo", "Install the command", "Run the setup"), the first one in_progress. ' +
  'Call it again the moment a step is done: mark it completed and the next one in_progress. Keep exactly one step in_progress while you work. ' +
  'When the plan changes, send the new list: add, rename or drop steps. Send the whole list every time. Mark every step completed before you report back.'

const scheduleParameters = Type.Object({
  note: Type.String({ description: 'What this task does when the reminder fires, in the words of the person who asked, e.g. "Remind them to call the vendor".' }),
  in: Type.Optional(Type.String({ description: 'Fire once after this long: 30s, 10m, 2h, 1d.' })),
  at: Type.Optional(Type.String({ description: 'Fire once at this ISO-8601 instant with its offset, e.g. 2026-12-12T09:00:00+01:00.' })),
  every: Type.Optional(Type.String({ description: 'Repeat on this period (at least 5m): 1h, 1d.' })),
  cron: Type.Optional(Type.String({ description: 'Repeat on a cron expression (at most once per 5 minutes), e.g. "0 15 * * 5" for Fridays 3 pm.' })),
  timezone: Type.Optional(Type.String({ description: 'IANA timezone of cron, e.g. Europe/Berlin. Default UTC.' })),
})

const SCHEDULE_DESCRIPTION =
  'Set a reminder on this task: at the time it fires, this task runs again with the note and does the work then. ' +
  'Give exactly one of in, at, every or cron. in or at fires once; every or cron repeats until the person marks the task done. ' +
  'Use it whenever the task names a time ("remind me in 30 sec", "tomorrow at 9 draft the update", "every Friday 3 pm"). Never wait or sleep instead.'

/** The one rule a Bot task with `schedule` reads: a task that names a time sets its reminder and ends the turn. */
export const SCHEDULE_RULE =
  `When the task names a time, call ${SCHEDULE_TOOL}, set the current step to 'Send the reminder', ` +
  "answer in ONE line that says when in the person's own words (\"Set. I'll remind you in 30 seconds.\"), and end the turn. " +
  'Never give a UTC clock time. When the reminder fires, do what the note says and answer in one short line.'

/** The system prompt section a Bot task reads every turn: the plan comes first. */
export const TASK_PLAN_SECTION =
  '## Your plan\n' +
  'The people who asked for this task watch it as a checklist of steps. ' +
  `Your first tool call is ${TASK_PLAN_TOOL} with the 2-7 steps you will take, the first one in_progress. ` +
  `After each step, call ${TASK_PLAN_TOOL} again: that step completed, the next one in_progress. ` +
  'Before your final report, every step is completed.'

/** The system prompt section of work the agent does itself: a plan for long work, none for an answer. */
export const DIRECT_PLAN_SECTION =
  '## Your plan\n' +
  'The person who asked can watch your work as a short checklist. ' +
  `When a request needs three or more steps of real work, first call ${TASK_PLAN_TOOL} with the 2-7 steps you will take, each a short verb-first phrase in the person's words, the first one in_progress. ` +
  `After each step, call ${TASK_PLAN_TOOL} again: that step completed, the next one in_progress. Before your final answer, every step is completed. ` +
  'For a question, a short answer or a single quick change, write no plan. Never mention the checklist in your answer.'

const DIRECT_DESCRIPTION =
  'Show the person your steps while you do longer work yourself. Use it for three or more steps of real work, never for a short answer. ' +
  'Send the whole list every time, 2-7 short verb-first steps in words a non-engineer understands, exactly one in_progress while you work, all completed before your final answer.'

/** The most times the task is told to write its plan first before its other calls go through anyway. */
export const PLAN_FIRST_REFUSALS = 2

/**
 * The plan-first rule, as state: an other tool call is refused (with the reason) until the
 * task has called `update_plan` once, at most `PLAN_FIRST_REFUSALS` times. A plan the API
 * refused still counts as tried, so a task never waits on a plan it cannot save. Pure.
 */
export function planFirstGate(): (toolName: string) => string | null {
  let tried = false
  let refused = 0
  return (toolName) => {
    if (toolName === TASK_PLAN_TOOL) {
      tried = true
      return null
    }
    if (tried || refused >= PLAN_FIRST_REFUSALS) return null
    refused += 1
    return `Write your plan first: call ${TASK_PLAN_TOOL} with the 2-7 steps you will take, the first one in_progress. Then make this call again.`
  }
}

/** `update_plan` for work the agent does itself (`DIRECT_PLAN_SECTION`): it never blocks another call. */
export function directPlan(host: { controlPlane(): ControlPlane | null }): InlineExtension {
  return {
    name: 'kortix-direct-plan',
    factory: (pi: ExtensionAPI) => {
      pi.on('before_agent_start', (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${DIRECT_PLAN_SECTION}` }))
      pi.on('session_start', () => {
        pi.registerTool({
          name: TASK_PLAN_TOOL,
          label: TASK_PLAN_TOOL,
          description: DIRECT_DESCRIPTION,
          parameters: parameters as never,
          executionMode: 'parallel' as const,
          execute: async (_id: string, params: { steps?: unknown }, signal: AbortSignal | undefined) =>
            toolReturn(await updatePlan(host.controlPlane(), params?.steps, signal, { stored: false })),
        })
      })
    },
  }
}

/**
 * The extension, bound to the runtime that hosts it. `reminders`: the project's `reminders` flag is on, so the
 * task also gets `schedule` and its rule.
 */
export function taskPlan(host: { controlPlane(): ControlPlane | null; reminders?: boolean }): InlineExtension {
  const section = host.reminders ? `${TASK_PLAN_SECTION}\n${SCHEDULE_RULE}` : TASK_PLAN_SECTION
  return {
    name: 'kortix-task-plan',
    factory: (pi: ExtensionAPI) => {
      const gate = planFirstGate()
      pi.on('before_agent_start', (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${section}` }))
      pi.on('tool_call', (event) => {
        const reason = gate(event.toolName)
        return reason ? { block: true, reason } : undefined
      })
      pi.on('session_start', () => {
        pi.registerTool({
          name: TASK_PLAN_TOOL,
          label: TASK_PLAN_TOOL,
          description: DESCRIPTION,
          parameters: parameters as never,
          executionMode: 'parallel' as const,
          execute: async (_id: string, params: { steps?: unknown }, signal: AbortSignal | undefined) => toolReturn(await updatePlan(host.controlPlane(), params?.steps, signal)),
        })
        if (!host.reminders) return
        pi.registerTool({
          name: SCHEDULE_TOOL,
          label: SCHEDULE_TOOL,
          description: SCHEDULE_DESCRIPTION,
          parameters: scheduleParameters as never,
          executionMode: 'parallel' as const,
          execute: async (_id: string, params: unknown, signal: AbortSignal | undefined) => toolReturn(await scheduleReminder(host.controlPlane(), params, signal)),
        })
      })
    },
  }
}

const STATUSES: readonly BotRunStepStatus[] = ['pending', 'in_progress', 'completed']

/** The steps the model sent, cleaned: titles trimmed and cut to the API's limit, empty or malformed steps dropped. Null when nothing is left. */
export function planSteps(raw: unknown): BotRunStep[] | null {
  if (!Array.isArray(raw)) return null
  const steps = raw.flatMap((step): BotRunStep[] => {
    if (!step || typeof step !== 'object') return []
    const { title, status } = step as { title?: unknown; status?: unknown }
    const text = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, BOT_RUN_STEP_TITLE_MAX) : ''
    if (!text || !STATUSES.includes(status as BotRunStepStatus)) return []
    return [{ title: text, status: status as BotRunStepStatus }]
  })
  return steps.length > 0 ? steps.slice(0, BOT_RUN_STEPS_MAX) : null
}

const BADGE: Record<BotRunStepStatus, string> = { pending: 'to do', in_progress: 'in progress', completed: 'done' }
const row = (step: BotRunStep): KortixCardRow => ({ title: step.title, badge: BADGE[step.status] })

/** `stored: false`: a session with no run to hold a plan (404) is no failure, the transcript has the call. */
export async function updatePlan(plane: ControlPlane | null, raw: unknown, signal?: AbortSignal, options: { stored?: boolean } = {}): Promise<MultiAgentToolResult> {
  const steps = planSteps(raw)
  if (!steps) return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: 'invalid', message: 'Send steps: a list of { title, status } with a non-empty title and status pending, in_progress or completed.' })
  if (!plane) return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: 'failed', message: 'This session has no Kortix control plane, so it cannot save a plan.' })
  const body: BotRunPlanBody = { steps }
  let answer
  try {
    answer = await callApi(plane, 'PUT', sessionPath(plane.projectId, plane.sessionId, '/plan'), body, signal)
  } catch (err) {
    return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: 'failed', message: `The Kortix API could not be reached: ${err instanceof Error ? err.message : String(err)}` })
  }
  if (answer.status !== 200 && !(options.stored === false && answer.status === 404)) return failure(TASK_PLAN_TOOL, 'update', 'Plan not saved', { kind: errorKind(answer.status), message: apiErrorMessage(answer, 'The plan was not saved') })
  const done = steps.filter((step) => step.status === 'completed').length
  const current = steps.find((step) => step.status === 'in_progress')
  return {
    ok: true,
    tool: TASK_PLAN_TOOL,
    action: 'update',
    card: { title: current ? current.title : done === steps.length ? 'Plan done' : 'Plan updated', subtitle: `${done} of ${steps.length} steps done`, status: 'done', rows: steps.map(row) },
    data: { steps },
  }
}

const WHEN_KEYS = ['in', 'at', 'every', 'cron'] as const

/** What the task reads when its reminder is stored in a workspace that pauses triggers. */
export const PAUSED_NOTE =
  'The reminder is saved, but triggers are paused for this workspace, so it does not fire. Tell the person that in one line. Do not say it will fire. Only a person resumes triggers.'

/** The reminder body the model's call makes, or the reason it is refused before any call. Pure. */
export function scheduleBody(raw: unknown): { body: Record<string, string> } | { error: string } {
  const params = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const text = (key: string) => (typeof params[key] === 'string' ? (params[key] as string).trim() : '')
  const note = text('note')
  if (!note) return { error: 'Send note: what this task does when the reminder fires.' }
  const when = WHEN_KEYS.filter((key) => text(key))
  if (when.length !== 1) return { error: 'Send exactly one of in, at, every or cron.' }
  const key = when[0]!
  const timezone = text('timezone')
  return { body: { prompt: note, [key]: text(key), ...(timezone ? { timezone } : {}) } }
}

export async function scheduleReminder(plane: ControlPlane | null, raw: unknown, signal?: AbortSignal): Promise<MultiAgentToolResult> {
  const parsed = scheduleBody(raw)
  if ('error' in parsed) return failure(SCHEDULE_TOOL, 'create', 'Reminder not set', { kind: 'invalid', message: parsed.error })
  if (!plane) return failure(SCHEDULE_TOOL, 'create', 'Reminder not set', { kind: 'failed', message: 'This session has no Kortix control plane, so it cannot set a reminder.' })
  let answer
  try {
    answer = await callApi(plane, 'POST', sessionPath(plane.projectId, plane.sessionId, '/chat-reminders'), parsed.body, signal)
    // Not a Bot's own chat or task (a delegate, a plain session, the flag off): the session's general
    // reminder route. Any other refusal (a workspace rule, the agent's permissions) is the answer.
    const code = (answer.body as { code?: unknown } | null)?.code
    if ((answer.status === 403 && code === 'bot_forbidden') || (answer.status === 404 && code === 'bot_not_found')) {
      answer = await callApi(plane, 'POST', sessionPath(plane.projectId, plane.sessionId, '/reminders'), parsed.body, signal)
    }
  } catch (err) {
    return failure(SCHEDULE_TOOL, 'create', 'Reminder not set', { kind: 'failed', message: `The Kortix API could not be reached: ${err instanceof Error ? err.message : String(err)}` })
  }
  if (answer.status !== 201 && answer.status !== 200) return failure(SCHEDULE_TOOL, 'create', 'Reminder not set', { kind: errorKind(answer.status), message: apiErrorMessage(answer, 'The reminder was not set') })
  const reminder = (answer.body ?? {}) as { id?: unknown; next_fire_at?: unknown; every?: unknown; cron?: unknown; scheduling?: { paused?: unknown; exempt?: unknown } | null }
  const next = typeof reminder.next_fire_at === 'string' ? reminder.next_fire_at : null
  const repeats = typeof reminder.every === 'string' || typeof reminder.cron === 'string'
  const data = { reminder_id: typeof reminder.id === 'string' ? reminder.id : null, next_fire_at: next, recurring: repeats }
  // Stored, but the workspace pauses its triggers: it does not fire until a person resumes them.
  if (reminder.scheduling?.paused === true && reminder.scheduling.exempt !== true) {
    return {
      ok: true,
      tool: SCHEDULE_TOOL,
      action: 'create',
      card: { title: 'Reminder saved, triggers paused', subtitle: 'It does not fire until a person resumes triggers', status: 'done' },
      data: { ...data, paused: true, note: PAUSED_NOTE },
    }
  }
  return {
    ok: true,
    tool: SCHEDULE_TOOL,
    action: 'create',
    card: { title: 'Reminder set', subtitle: next ? `${repeats ? 'Next' : 'At'} ${next}` : 'Set', status: 'done' },
    data,
  }
}
