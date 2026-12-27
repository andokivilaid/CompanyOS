/**
 * `monitor`: a command runs in the background; each line
 * it prints reaches the session as a platform notice, also after the turn
 * ended. A detached `nohup` job covers "check it later in this turn"; only a
 * notice can wake the agent once the turn is over.
 *
 * Lines are batched: the first line opens a window of `BATCH_MS`, and one
 * notice carries every line of that window (at most `BATCH_MAX_LINES`). The
 * command's exit, or the deadline, sends a last notice.
 */
import { spawn } from 'node:child_process'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'
import { AGENT_SHELL_ENV } from '../../shared/agent-env-file'

export const MONITOR_DEFAULT_TIMEOUT_MS = 300_000
/** The box stops programs once the session idles, so a longer watch belongs in a schedule. */
export const MONITOR_MAX_TIMEOUT_MS = 3_600_000
const BATCH_MS = 1_500
const BATCH_MAX_LINES = 100
const LINE_MAX_CHARS = 2_000

/**
 * One Monitor event, as the API's task-notice route takes it: the API writes the notice text, so the
 * box can post only a Monitor notice.
 */
export type MonitorEvent =
  | { kind: 'lines'; lines: string[] }
  | { kind: 'ended'; exitCode: number | null }
  | { kind: 'expired'; afterSeconds: number }
  | { kind: 'failed'; error: string }

/** Sends one Monitor event into this session. `key` is unique per notice, for the API's idempotency. */
export type DeliverNotice = (notice: { monitorId: string; description: string; event: MonitorEvent }, key: string) => Promise<void>

const monitorSchema = Type.Object(
  {
    command: Type.String({ minLength: 1, description: 'Shell command or script. Each stdout line is an event; exit ends the watch.' }),
    description: Type.String({ minLength: 1, description: 'Short description of what you are watching (shown to the person and in each event).' }),
    timeout_ms: Type.Optional(Type.Integer({ description: `Stop the monitor after this many ms (default ${MONITOR_DEFAULT_TIMEOUT_MS}, max ${MONITOR_MAX_TIMEOUT_MS}). You are told when it expires.` })),
  },
  { additionalProperties: false },
)


export function createMonitorTool(options: { cwd: string; deliver: DeliverNotice; env?: () => NodeJS.ProcessEnv }): AgentTool<typeof monitorSchema, { id: string; pid: number | undefined }> {
  let count = 0
  return {
    name: 'monitor',
    label: 'monitor',
    description:
      'Run a command in the background and get each line it prints as a new message, while you keep working and after your turn has ended. ' +
      'Use it to watch something: a log, a deploy, a queue, a page. Filter the output so only lines you need print (grep --line-buffered). ' +
      'The call returns at once with the monitor id and the process group to stop: kill -- -<pgid>.',
    parameters: monitorSchema,
    async execute(_toolCallId, params) {
      const timeoutMs = Math.min(Math.max(params.timeout_ms ?? MONITOR_DEFAULT_TIMEOUT_MS, 1_000), MONITOR_MAX_TIMEOUT_MS)
      count += 1
      const id = `m${count}-${Date.now().toString(36)}`
      const label = `Monitor ${id} (${params.description})`
      const child = spawn('bash', ['-lc', params.command], {
        cwd: options.cwd,
        env: { ...(options.env?.() ?? process.env), ...AGENT_SHELL_ENV },
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      let seq = 0
      let pending: string[] = []
      let timer: ReturnType<typeof setTimeout> | null = null
      const send = (event: MonitorEvent) => {
        seq += 1
        void options.deliver({ monitorId: id, description: params.description, event }, `${id}:${seq}`).catch(() => undefined)
      }
      const flush = () => {
        if (timer) clearTimeout(timer)
        timer = null
        if (pending.length === 0) return
        send({ kind: 'lines', lines: pending })
        pending = []
      }
      let partial = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        const lines = (partial + chunk).split('\n')
        partial = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          pending.push(line.length > LINE_MAX_CHARS ? `${line.slice(0, LINE_MAX_CHARS)}…` : line)
          if (pending.length >= BATCH_MAX_LINES) flush()
        }
        if (pending.length > 0 && !timer) timer = setTimeout(flush, BATCH_MS)
      })
      let expired = false
      const deadline = setTimeout(() => {
        expired = true
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch {
          /* already gone */
        }
      }, timeoutMs)
      deadline.unref?.()
      child.once('exit', (code) => {
        clearTimeout(deadline)
        if (partial.trim()) pending.push(partial)
        flush()
        send(expired ? { kind: 'expired', afterSeconds: Math.round(timeoutMs / 1000) } : { kind: 'ended', exitCode: code })
      })
      child.once('error', (err) => send({ kind: 'failed', error: err.message }))
      return {
        content: [{ type: 'text', text: `${label} started, process group ${child.pid}. Each line it prints arrives as a new message. Stop it with: kill -- -${child.pid}` }],
        details: { id, pid: child.pid },
      }
    },
  }
}
