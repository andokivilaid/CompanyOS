import { setTimeout as sleep } from 'node:timers/promises'
import type { KortixToolError } from '@kortix/api-contract/kortix-tool-card'
import { cliError, parseJson, runKortix, type PlatformToolContext } from './platform'
import { lastAnswer } from './kortix_sessions'
/**
 * The ids the API issues for runtime rows: `reminder.<12 hex>` (a loop of a
 * session, `session-reminders.ts`), `trigger.<12 hex>` (`runtime-triggers.ts`),
 * `automation.<12 hex>` (a runtime trigger from before the rename). The same
 * shape as the CLI's `RUNTIME_ID`.
 */
export const RUNTIME_ID = /^(?:reminder|trigger|automation)\.[0-9a-f]{12}$/
export const short = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/**
 * Run one command and parse its JSON. A project feature flag that is off (403
 * `feature_disabled`) prints the server's sentence on stderr, with no machine
 * line: it becomes one plain instruction for the person.
 */
export async function runJson<T>(args: string[], context: PlatformToolContext): Promise<{ value: T } | { error: KortixToolError }> {
  const run = await runKortix(args, context)
  if (run.code !== 0) {
    const off = run.stderr.split('\n').find((line) => /is not enabled for this (project|workspace)/.test(line))
    if (off) {
      const sentence = off.replace(/^\W+/, '').trim()
      return { error: { kind: 'failed', message: `${sentence} Ask the person or a workspace admin to turn it on.`, note: `${sentence} A workspace admin can turn it on.` } }
    }
    return { error: cliError(run) }
  }
  const value = parseJson<T>(run.stdout)
  return value === null ? { error: { kind: 'failed', message: 'The command answered with no JSON.' } } : { value }
}
type TestRun = { status?: string; run_status?: string | null; error?: string | null; run_error?: string | null; session_id?: string | null; started_at?: string }

/** Resolve the newest test run and its session once; admission only consults fired runs. */
async function newestTestRun(id: string, ranAt: number, context: PlatformToolContext, admission = false) {
  const read = await runJson<{ runs?: TestRun[] }>(['triggers', 'runs', id, '--limit=5', '--json'], context)
  if ('error' in read) return read
  const run = read.value.runs?.find((r) => Date.parse(r.started_at ?? '') >= ranAt - 120_000)
  // The API settles a run's status from its turns minutes after the session ends: its session decides.
  const session = run?.run_status === 'running' && run.session_id && (admission ? run.status === 'fired' : run.status !== 'queued' && run.status !== 'running')
    ? await runJson<{ board_state?: string | null }>(['sessions', 'show', run.session_id, '--json'], context) : null
  const state = session && !('error' in session) ? session.value.board_state : null
  return { run, board: state === 'completed' || state === 'idle' ? 'completed' : state === 'failed' || state === 'stopped' ? state : null }
}

/**
 * What this session's tests of an automation showed since it was last saved: a run (`matched`) and a skip
 * (`skipped`). `resume` reads it: an automation goes live only after its test passed (QualiLoop e2e on dev:
 * it went live after one matching sample, or after a change with no new test). In this process only: after a
 * daemon restart the automation is tested again.
 */
const TESTED = new Map<string, { matched: boolean; skipped: boolean; ranAt?: number }>()
const testedKey = (context: PlatformToolContext, name: string) => `${context.env.KORTIX_SESSION_ID ?? ''}:${name}`
export const resetTest = (context: PlatformToolContext, name: string) => TESTED.delete(testedKey(context, name))
export function noteTest(context: PlatformToolContext, name: string, outcome: 'matched' | 'skipped', ranAt?: number) {
  const seen = TESTED.get(testedKey(context, name)) ?? { matched: false, skipped: false }
  TESTED.set(testedKey(context, name), { ...seen, [outcome]: true, ...(ranAt ? { ranAt } : {}) })
}

/** What a run's session answered last ('' when it has not answered, or the log is unreadable). */
export async function sessionAnswer(sessionId: string, context: PlatformToolContext): Promise<string> {
  const log = await runJson<unknown>(['sessions', 'log', sessionId, '--limit', '20', '--json'], context)
  return 'error' in log ? '' : lastAnswer(log.value)
}

/**
 * How long run_now waits for its test run to settle. A test run takes 1 to 3 minutes, and a reply that
 * only says "the test is running, I'll check later" leaves the person with no answer (Agent Evals on dev:
 * 4 of 12 trials ended that way). Polls are counted, not timed: a test may freeze the clock.
 */
export const RUN_NOW_WAIT = { pollMs: 10_000, polls: 15 }

/** A test run's outcome once run_now waited for it: what the card says and what the data carries. */
export async function testRunOutcome(id: string, ranAt: number, context: PlatformToolContext) {
  // The run run_now started (the newest since ranAt, 2 min of clock slack), once it settled or the wait ran out.
  let run: TestRun | undefined
  let settled = false
  for (let poll = 0; poll < RUN_NOW_WAIT.polls && !context.signal?.aborted && !settled; poll++) {
    if (poll > 0) {
      try {
        await sleep(RUN_NOW_WAIT.pollMs, undefined, { signal: context.signal })
      } catch (error) {
        if (context.signal?.aborted) break
        throw error
      }
      if (context.signal?.aborted) break
    }
    const read = await newestTestRun(id, ranAt, context)
    if ('error' in read) break
    run = read.board && read.run ? { ...read.run, run_status: read.board } : read.run
    settled = !!run && run.status !== 'queued' && run.status !== 'running' && run.run_status !== 'running'
  }
  const answer = settled && run?.session_id ? await sessionAnswer(run.session_id, context) : ''
  const failed = !!run && (run.status === 'failed' || run.status === 'rejected' || run.run_status === 'failed' || run.run_status === 'stopped')
  const outcome = !settled ? 'still running' : failed ? 'failed' : run?.status === 'skipped' ? 'skipped' : 'finished'
  const said = answer ? `It said: ${short(answer, 400)}` : ''
  const why = outcome === 'failed' ? [run?.error || run?.run_error, said].filter(Boolean).join(' ') : outcome === 'skipped' ? run?.error || '' : said
  return { outcome, why, data: { id, settled, outcome, status: run?.status ?? null, run_status: run?.run_status ?? null, error: run?.error || run?.run_error || null, session_id: run?.session_id ?? null, ...(answer ? { answer: answer.slice(0, 2000) } : {}) } }
}

/**
 * Why a run_now test does not count yet: its run has not finished, or it failed. A run_now only
 * starts the run, and QualiLoop journeys on dev resumed schedules while the test was still running
 * or after it failed. The run is the newest one since run_now (2 min of clock slack); null = it succeeded.
 * Why `resume` must wait: what this session's tests have not shown yet, or null when it may go live.
 */
export async function untested(id: string, context: PlatformToolContext): Promise<string | null> {
  const seen = TESTED.get(testedKey(context, id)) ?? { matched: false, skipped: false }
  // A run_now this session started counts once its run succeeded.
  if (seen.ranAt) {
    const read = await newestTestRun(id, seen.ranAt, context, true)
    if ('error' in read) return `Could not read the test run of ${id}: read its runs, then resume.`
    const { run, board } = read
    const retry = 'If the person said to skip the test, call resume with force: true.'
    if (!run) return `The test run has not shown up yet: read the runs of ${id}, then resume. ${retry}`
    // The API settles a run's status from its turns minutes after the session ends (Agent Evals on dev:
    // the worker had reported, the run still read running, and resume was refused): its session decides.
    if (board && board !== 'completed') return `The test run ${board}: fix it and run_now again before it goes live. ${retry}`
    if (!board && (run.status === 'queued' || run.status === 'running' || run.run_status === 'running')) return `The test run is still running: wait for it, read its result with runs, then resume. ${retry}`
    if (!board && (run.status === 'failed' || run.status === 'rejected' || run.run_status === 'failed')) return `The test run failed (${run.error || run.run_error || 'no reason given'}): fix it and run_now again before it goes live. ${retry}`
    if (!board && run.status === 'skipped') return `The test run was skipped (${run.error || 'no reason given'}): it has not shown the work yet. ${retry}`
  }
  if (RUNTIME_ID.test(id)) return seen.matched ? null : `Test it first: run_now ${id}, read its runs, then resume. If the person said to skip the test, call resume with force: true.`
  const shown = await runJson<{ type?: string; filter?: Record<string, unknown> | null }>(['triggers', 'show', id, '--json'], context)
  // An App event automation starts live (its test is a real App event); one the CLI cannot read is not blocked here.
  if ('error' in shown || shown.value.type === 'app') return null
  const filtered = !!shown.value.filter && Object.keys(shown.value.filter).length > 0
  // With no filter, a dry run always matches and shows nothing (Agent Evals on dev: a weekday automation
  // went live after one, and the reply said it was tested): only a run_now that succeeded is its test.
  if (!filtered && !seen.ranAt) return `A dry run shows nothing for an automation with no filter: run_now ${id}, read its runs, then resume once the run succeeded. If the person said to skip the test, call resume with force: true.`
  if (!seen.matched) return `Test it first: \`test\` ${id} with a sample that should run${filtered ? ', and one that should be skipped' : ''}, then resume. If the person said to skip the test, call resume with force: true.`
  if (filtered && !seen.skipped) return `Its filter is untested: \`test\` ${id} with a sample that should be skipped, then resume. If the person said to skip the test, call resume with force: true.`
  return null
}

