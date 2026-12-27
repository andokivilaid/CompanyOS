/** Real Pi program turns over authenticated loopback HTTP; setup runs actual local Bash. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionLogMessage } from '@kortix/api-contract/session-log'
import { buildDaemonApp } from '@/app/server'
import { loadConfig } from '@/harness/harness'
import { requirePiConfig } from '@/harness/pi/config'
import { createPiHarnessService, type PiHarnessService } from '@/harness/pi/service'
import { programStep } from '@/harness/pi/program'
import { runWorkspaceSetup, workspaceSetupStatus, type WorkspaceSetupSpec } from '@/harness/shared/workspace-setup'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { signTestUserContext } from './helpers/daemon-test-app'

const token = 'synthetic-program-setup-token'
let workspace: string
let service: PiHarnessService | undefined
let server: ReturnType<typeof Bun.serve> | undefined
let gateway: ReturnType<typeof Bun.serve> | undefined
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  resetKortixEventBusForTests()
  workspace = mkdtempSync(join(tmpdir(), 'pi-program-setup-'))
  for (const name of ['HOME', 'KORTIX_MANAGED_SKILLS_DIR', 'KORTIX_PT_ENV_PATH']) saved.set(name, process.env[name])
  process.env.HOME = workspace
  process.env.KORTIX_MANAGED_SKILLS_DIR = join(workspace, 'absent')
  process.env.KORTIX_PT_ENV_PATH = join(workspace, 'absent')
})
afterEach(async () => {
  await service?.lifecycle.stop()
  service = undefined
  server?.stop(true)
  server = undefined
  gateway?.stop(true)
  gateway = undefined
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(workspace, { recursive: true, force: true })
  resetKortixEventBusForTests()
})

async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 3000
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('local program fixture did not settle')
    await Bun.sleep(2)
  }
}

const setupOptions = () => ({ workspace, baseRef: 'dev', statusPath: join(workspace, 'status.json'), logPath: join(workspace, 'setup.log'), notePath: join(workspace, 'setup.md') })

function gatedSetup(fail = false) {
  const spec: WorkspaceSetupSpec = { version: 1, repos: [], setup: [{ run: `echo setup-started; touch setup-started; while [ ! -f release ]; do sleep 0.002; done; ${fail ? 'echo setup-failed; exit 7' : 'printf ready > ready; echo setup-done; echo setup >> setup-count'}` }] }
  const pending = runWorkspaceSetup(spec, setupOptions())
  return { pending, spec, release: () => writeFileSync(join(workspace, 'release'), '') }
}

async function boot() {
  gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
    if (new URL(request.url).pathname.endsWith('/models')) return Response.json({ models: {} })
    throw new Error('program turns must never call a model')
  } })
  const env = {
    KORTIX_LLM_BASE_URL: `http://127.0.0.1:${gateway.port}/v1/llm`,
    KORTIX_HARNESS: 'pi', KORTIX_WORKSPACE: workspace, KORTIX_PROJECT_TARGET: workspace,
    KORTIX_PI_STATE_DIR: join(workspace, '.state'), KORTIX_PI_AGENT_DIR: join(workspace, '.pi-agent'), KORTIX_PI_PACKAGES_DIR: join(workspace, '.pi-packages'),
    KORTIX_PROJECT_AUTO_CLONE: '0', KORTIX_TOKEN: token, KORTIX_SESSION_ID: 'synthetic-program',
    KORTIX_AGENT_NAME: 'runner', KORTIX_FEATURE_FLAGS: 'program_agents', PATH: process.env.PATH ?? '',
    KORTIX_COMPILED_AGENT_CONFIG: JSON.stringify({ default_agent: 'runner', agent: { runner: { run: 'cat ready; printf "|"; cat; echo run >> program-count', tools: { '*': false } } } }),
  }
  const cfg = requirePiConfig(loadConfig(env))
  service = createPiHarnessService(cfg, undefined, { env })
  await service.lifecycle.start()
  const app = buildDaemonApp(cfg, service, Date.now(), { timeline: [] })
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
  const context = signTestUserContext({ userId: 'synthetic-user', sandboxId: 'synthetic-box', sandboxRole: 'owner' }, token)
  const base = `http://127.0.0.1:${server.port}/kortix/runtime`
  const call = (path: string, body?: unknown) => fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Kortix-User-Context': context, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const runtime = service.runtime()
  if (!runtime) throw new Error('native Pi did not start')
  return { runtime, call, prompt: async (text: string) => {
    expect((await call(`/sessions/${runtime.rootId}/prompt`, { parts: [{ type: 'text', text }] })).status).toBe(202)
    await until(() => runtime.busy())
  }, log: async () => {
    const response = await call('/log')
    expect(response.status).toBe(200)
    return (await response.json()) as { messages: SessionLogMessage[] }
  } }
}

const replies = (messages: SessionLogMessage[]) => messages.filter((message) => message.role === 'assistant').map((message) => ({ status: message.status, text: message.blocks.flatMap((block) => block.type === 'text' ? [block.text] : []).join(''), error: message.error }))

test('native program without configured setup does not wait', async () => {
  expect(workspaceSetupStatus()).toBeNull()
  writeFileSync(join(workspace, 'ready'), 'ready')
  const rig = await boot()
  const started = performance.now()
  await rig.prompt('no setup 41')
  await until(() => !rig.runtime.busy())
  expect(replies((await rig.log()).messages)).toEqual([{ status: 'complete', text: 'ready|no setup 41', error: null }])
  expect(performance.now() - started).toBeLessThan(250)
})

test('native program wakes when gated Bash setup settles, then done and reused setup run without delay', async () => {
  const rig = await boot()
  const setup = gatedSetup()
  try {
    await until(() => existsSync(join(workspace, 'setup-started')))
    await rig.prompt('alpha 17')
    // Native program startup has no output until setup settles; hold its gate for one turn.
    await Bun.sleep(10)
    expect(existsSync(join(workspace, 'program-count'))).toBe(false)
    const started = performance.now()
    setup.release()
    expect((await setup.pending).state).toBe('done')
    await until(() => !rig.runtime.busy())
    const page = await rig.log()
    const elapsed = performance.now() - started
    expect(replies(page.messages)).toEqual([{ status: 'complete', text: 'ready|alpha 17', error: null }])
    expect(readFileSync(join(workspace, 'program-count'), 'utf8')).toBe('run\n')
    expect(readFileSync(setupOptions().logPath, 'utf8')).toContain('setup-started\nsetup-done\n')
    console.log(`setup-release-to-terminal-log-ms=${elapsed.toFixed(2)}`)
    expect(elapsed).toBeLessThan(250)
    for (const reuse of [false, true]) {
      if (reuse) expect((await runWorkspaceSetup(setup.spec, setupOptions())).reused).toBe(true)
      const start = performance.now()
      await rig.prompt('beta 29')
      await until(() => !rig.runtime.busy())
      expect(replies((await rig.log()).messages).at(-1)?.text).toBe('ready|beta 29')
      expect(performance.now() - start).toBeLessThan(250)
    }
    expect(readFileSync(join(workspace, 'setup-count'), 'utf8')).toBe('setup\n')
    expect(readFileSync(join(workspace, 'program-count'), 'utf8')).toBe('run\nrun\nrun\n')
  } finally { setup.release(); await setup.pending }
})

test('native Stop wakes immediately, never spawns the program, and leaves shared setup running', async () => {
  const rig = await boot()
  const setup = gatedSetup()
  try {
    await until(() => existsSync(join(workspace, 'setup-started')))
    await rig.prompt('do not launch')
    await Bun.sleep(10)
    const started = performance.now()
    expect((await rig.call(`/sessions/${rig.runtime.rootId}/abort`, {})).status).toBe(200)
    await until(() => !rig.runtime.busy())
    const page = await rig.log()
    const elapsed = performance.now() - started
    expect(replies(page.messages).at(-1)?.status).toBe('aborted')
    expect(workspaceSetupStatus()?.state).toBe('running')
    expect(existsSync(join(workspace, 'program-count'))).toBe(false)
    console.log(`stop-to-terminal-log-ms=${elapsed.toFixed(2)}`)
    expect(elapsed).toBeLessThan(250)
  } finally { setup.release(); expect((await setup.pending).state).toBe('done') }
  expect(existsSync(join(workspace, 'program-count'))).toBe(false)
})

test('native setup failure preserves the exact error and setup log, without a program spawn', async () => {
  const rig = await boot()
  const setup = gatedSetup(true)
  try {
    await until(() => existsSync(join(workspace, 'setup-started')))
    await rig.prompt('must not launch')
    await Bun.sleep(10)
    const started = performance.now()
    setup.release()
    expect((await setup.pending).state).toBe('failed')
    await until(() => !rig.runtime.busy())
    const reply = replies((await rig.log()).messages).at(-1)
    expect(reply?.status).toBe('error')
    expect(reply?.error?.message).toBe(`The workspace setup failed at \`${setup.spec.setup[0]?.run}\` (exit 7), so the program did not run. The setup log is ${setupOptions().logPath}.`)
    expect(readFileSync(setupOptions().logPath, 'utf8')).toContain('setup-started\nsetup-failed\n')
    expect(existsSync(join(workspace, 'program-count'))).toBe(false)
    const elapsed = performance.now() - started
    console.log(`failure-release-to-terminal-log-ms=${elapsed.toFixed(2)}`)
    expect(elapsed).toBeLessThan(250)
  } finally { setup.release(); await setup.pending }
})

test('multiple program waiters share one setup; abort and settlement remove abort listeners', async () => {
  const setup = gatedSetup()
  const stopped = new AbortController()
  const controllers = [stopped, new AbortController(), new AbortController()]
  const streams = controllers.map((controller, index) => programStep({ command: `cat ready; echo child-${index} >> children`, cwd: workspace, enabled: true, agent: `child-${index}`, sessionId: `synthetic-child-${index}`, eventDir: join(workspace, `events-${index}`) }, { messages: [] }, { signal: controller.signal }))
  try {
    await until(() => controllers.every((controller) => getEventListeners(controller.signal, 'abort').length > 0))
    stopped.abort()
    expect((await streams[0]?.result())?.stopReason).toBe('aborted')
    expect(getEventListeners(stopped.signal, 'abort')).toHaveLength(0)
    expect(workspaceSetupStatus()?.state).toBe('running')
    setup.release()
    await setup.pending
    expect((await streams[1]?.result())?.stopReason).toBe('stop')
    expect((await streams[2]?.result())?.stopReason).toBe('stop')
    expect(readFileSync(join(workspace, 'children'), 'utf8').trim().split('\n').sort()).toEqual(['child-1', 'child-2'])
    expect(readFileSync(join(workspace, 'setup-count'), 'utf8')).toBe('setup\n')
    for (const controller of controllers) expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  } finally { setup.release(); await setup.pending }
})
