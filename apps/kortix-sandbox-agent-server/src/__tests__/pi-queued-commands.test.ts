/**
 * A prompt that pi's prompt path acts on (an extension command, `/skill:`, a
 * prompt template) is never steered and never appended `noReply`: pi's steering
 * queue and the session store hand the text to the model as it is, so a queued
 * `/name args` reached the model as a user message and the extension's command
 * never ran. The steer route refuses it with 409 `no_active_turn`, apps/api
 * then sends it as the next turn (its steer fallback), and the turn runs the
 * command as a direct prompt does.
 *
 * Black-box through the daemon's runtime routes, with a real pi runtime and a
 * repo extension that registers one command. The model is a local fake.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STEER_NO_ACTIVE_TURN_CODE } from '@kortix/api-contract/runtime-relay'
import { buildDaemonApp } from '@/app/server'
import { loadConfig } from '@/harness/harness'
import type { PiBootState } from '@/harness/pi/boot-state'
import { requirePiConfig } from '@/harness/pi/config'
import { MessageIdClock } from '@/harness/pi/message-id'
import { createPiHarnessService, type PiHarnessService } from '@/harness/pi/service'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { startFakeModel, type Step } from './helpers/fake-model'

const TOKEN = 'pi-queued-commands-token'
const MODEL_ID = 'test-model'

/** Appends `<args>` to `<workspace>/testcmd.log` each time `/testcmd <args>` runs. */
const COMMAND_EXTENSION = `import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
export default function (pi) {
  pi.registerCommand('testcmd', {
    description: 'test command',
    handler: async (args, ctx) => appendFileSync(join(ctx.cwd, 'testcmd.log'), args + '\\n'),
  })
}
`

interface Rig {
  service: PiHarnessService
  workspace: string
  root: string
  post: (path: string, body: unknown) => Promise<Response>
}

let model: ReturnType<typeof startFakeModel>
const rigs: Rig[] = []
const saved: Record<string, string | undefined> = {}

beforeAll(() => {
  model = startFakeModel(MODEL_ID, { [MODEL_ID]: { name: 'Test Model', limit: { context: 64_000, output: 4_096 } } })
})
afterAll(() => model.stop())
beforeEach(() => {
  resetKortixEventBusForTests()
  const absent = join(tmpdir(), 'pi-queued-commands-absent')
  for (const [key, value] of Object.entries({ HOME: mkdtempSync(join(tmpdir(), 'pi-queued-commands-home-')), KORTIX_MANAGED_SKILLS_DIR: absent, KORTIX_PT_ENV_PATH: absent })) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
})
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.service.lifecycle.stop().catch(() => {})
    rmSync(rig.workspace, { recursive: true, force: true })
  }
  rmSync(process.env.HOME!, { recursive: true, force: true })
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetKortixEventBusForTests()
})

async function boot(script: Step[]): Promise<Rig> {
  const workspace = mkdtempSync(join(tmpdir(), 'pi-queued-commands-'))
  mkdirSync(join(workspace, 'extensions'), { recursive: true })
  writeFileSync(join(workspace, 'extensions', 'testcmd.ts'), COMMAND_EXTENSION)
  model.script(script)
  const env: NodeJS.ProcessEnv = {
    KORTIX_HARNESS: 'pi',
    KORTIX_LLM_BASE_URL: model.url,
    KORTIX_PI_STATE_DIR: join(workspace, '.state'),
    KORTIX_PI_AGENT_DIR: join(workspace, '.pi-agent'),
    KORTIX_PI_PACKAGES_DIR: join(workspace, '.pi-packages'),
    KORTIX_PI_PACKAGES: JSON.stringify(['./extensions/testcmd.ts']),
    KORTIX_PROJECT_AUTO_CLONE: '0',
    KORTIX_WORKSPACE: workspace,
    KORTIX_PROJECT_TARGET: workspace,
    KORTIX_TOKEN: TOKEN,
    KORTIX_SESSION_ID: 'sess-queued-commands',
    KORTIX_PROJECT_ID: 'proj-queued-commands',
    KORTIX_PI_TURN_RETRY_BASE_MS: '5',
  }
  const cfg = requirePiConfig(loadConfig(env))
  const service = createPiHarnessService(cfg, undefined, { env })
  const bootState: PiBootState = { timeline: [], initialRuntimeSessionRequired: false }
  await service.lifecycle.start()
  const app = buildDaemonApp(cfg, service, Date.now(), bootState)
  // As apps/api sends it: the service bearer plus the service-call mark.
  const post = (path: string, body: unknown) =>
    Promise.resolve(
      app.request(path, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'X-Kortix-Service-Call': '1' },
        body: JSON.stringify(body),
      }),
    )
  const rig: Rig = { service, workspace, root: service.runtime()!.rootId, post }
  rigs.push(rig)
  expect(service.runtime()!.extensionStatus().failed).toEqual([])
  return rig
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await Bun.sleep(5)
  }
}

const ids = new MessageIdClock()
const prompt = (r: Rig, text: string, extra: Record<string, unknown> = {}) =>
  r.post(`/kortix/runtime/sessions/${r.root}/prompt`, { message_id: ids.mint(Date.now()), parts: [{ type: 'text', text }], ...extra })
const steer = (r: Rig, text: string) => r.post(`/kortix/runtime/sessions/${r.root}/steer`, { message_id: ids.mint(Date.now()), parts: [{ type: 'text', text }] })
const ran = (r: Rig) => (existsSync(join(r.workspace, 'testcmd.log')) ? readFileSync(join(r.workspace, 'testcmd.log'), 'utf8').split('\n').filter(Boolean) : [])
/** Every model request since `from`, as one string: what the model read. */
const modelRead = (from: number) => JSON.stringify(model.bodies.slice(from))

describe('a queued extension command runs its handler, never reaches the model as text', () => {
  test('while a turn runs: the steer is refused 409 no_active_turn, and the next turn runs the command', async () => {
    const r = await boot([{ tool: 'bash', args: { command: 'sleep 1' } }, { text: 'first done' }])
    const rt = r.service.runtime()!
    const from = model.bodies.length
    expect((await prompt(r, 'first')).status).toBe(202)
    await waitFor(() => rt.busy() && model.bodies.length > from)

    const refused = await steer(r, '/testcmd busy-arg')
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { code: string }).code).toBe(STEER_NO_ACTIVE_TURN_CODE)
    // A plain steer still joins the running turn.
    expect((await steer(r, 'PLAIN-STEER')).status).toBe(202)

    await waitFor(() => !rt.busy())
    expect(modelRead(from)).toContain('PLAIN-STEER')
    // apps/api's fallback: the refused row starts the next turn as a prompt.
    const calls = model.bodies.length
    expect((await prompt(r, '/testcmd busy-arg')).status).toBe(202)
    await waitFor(() => ran(r).length === 1 && !rt.busy())
    expect(ran(r)).toEqual(['busy-arg'])
    expect(model.bodies.length).toBe(calls)
    expect(modelRead(from)).not.toContain('/testcmd')
  })

  test('while idle: the prompt runs the command and makes no model call', async () => {
    const r = await boot([])
    const rt = r.service.runtime()!
    const from = model.bodies.length
    expect((await prompt(r, '/testcmd idle-arg')).status).toBe(202)
    await waitFor(() => ran(r).length === 1 && !rt.busy())
    expect(ran(r)).toEqual(['idle-arg'])
    expect(model.bodies.length).toBe(from)
  })

  test('a noReply command (a Stop-release batch row) runs the command instead of joining the context as text', async () => {
    const r = await boot([{ text: 'answered' }])
    const rt = r.service.runtime()!
    const from = model.bodies.length
    expect((await prompt(r, '/testcmd quiet-arg', { no_reply: true })).status).toBe(202)
    await waitFor(() => ran(r).length === 1 && !rt.busy())
    expect((await prompt(r, 'next question')).status).toBe(202)
    await waitFor(() => model.bodies.length > from && !rt.busy())
    expect(ran(r)).toEqual(['quiet-arg'])
    expect(modelRead(from)).not.toContain('/testcmd')
  })

  test('a slash prompt no command, skill or template matches is steered as text', async () => {
    const r = await boot([{ tool: 'bash', args: { command: 'sleep 1' } }, { text: 'done' }])
    const rt = r.service.runtime()!
    const from = model.bodies.length
    expect((await prompt(r, 'first')).status).toBe(202)
    await waitFor(() => rt.busy() && model.bodies.length > from)
    expect((await steer(r, '/workspace/notes.md is the file')).status).toBe(202)
    await waitFor(() => !rt.busy())
    expect(modelRead(from)).toContain('/workspace/notes.md is the file')
    expect(ran(r)).toEqual([])
  })
})
