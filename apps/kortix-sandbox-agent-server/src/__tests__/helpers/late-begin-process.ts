/** Real authenticated Pi prompt and daemon journal against a loopback API only. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const input = z.object({ apiUrl: z.string().url(), projectId: z.string(), sessionId: z.string(), token: z.string() }).parse(JSON.parse(await Bun.stdin.text()))
assert.equal(new URL(input.apiUrl).hostname, '127.0.0.1')
const workspace = await mkdtemp(join(tmpdir(), 'pi-late-begin-'))
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, {
  HOME: workspace, PATH: '/usr/local/bin:/usr/bin:/bin',
  KORTIX_MANAGED_SKILLS_DIR: join(workspace, 'absent'), KORTIX_PT_ENV_PATH: join(workspace, 'absent'),
  KORTIX_HARNESS: 'pi', KORTIX_PROJECT_AUTO_CLONE: '0',
  KORTIX_WORKSPACE: workspace, KORTIX_PROJECT_TARGET: workspace,
  KORTIX_PI_STATE_DIR: join(workspace, '.state'), KORTIX_PI_AGENT_DIR: join(workspace, '.pi-agent'),
  KORTIX_PI_PACKAGES_DIR: join(workspace, '.pi-packages'),
  KORTIX_API_URL: input.apiUrl, KORTIX_PROJECT_ID: input.projectId,
  KORTIX_SESSION_ID: input.sessionId, KORTIX_TOKEN: input.token,
})
const { startFakeModel } = await import('./fake-model')
const model = startFakeModel('test-model', { 'test-model': { name: 'Scripted local model', limit: { context: 64_000, output: 4_096 } } })
model.script([{ text: 'The short turn finished.' }])
const env = { ...process.env, KORTIX_LLM_BASE_URL: model.url, KORTIX_TOKEN: 'dummy-inference-key' }
const { loadConfig } = await import('@/harness/harness')
const { requirePiConfig } = await import('@/harness/pi/config')
const { createPiHarnessService } = await import('@/harness/pi/service')
const { buildDaemonApp } = await import('@/app/server')
const { signTestUserContext } = await import('./daemon-test-app')
const { createPiSessionLogPort } = await import('@/harness/pi/session-log')
const { startSessionLogJournal, stopSessionLogJournal } = await import('@/harness/shared/session-log-journal')
const { relayTurnBegin, relayTurnEnd, turnEndAfterBegin } = await import('@/harness/shared/turn-relay')
const order = turnEndAfterBegin()
const ended = Promise.withResolvers<boolean>()
let messageId = ''
const cfg = requirePiConfig(loadConfig(env))
const service = createPiHarnessService(cfg, undefined, { env, releases: { api: null }, hooks: {
  onTurnBegin: (frame) => {
    messageId = frame.messageId
    order.begin(frame.messageId, relayTurnBegin(frame.rootId, frame.messageId))
  },
  onTurnEnd: (frame) => {
    void order.end(frame.messageId).then(() => relayTurnEnd({ runtimeSessionId: frame.rootId, ...frame })).then(ended.resolve, ended.reject)
  },
} })
try {
  await service.lifecycle.start()
  const runtime = service.runtime()
  assert(runtime)
  assert(startSessionLogJournal(createPiSessionLogPort(() => runtime.sessionLogSnapshot()), { generation: 0 }))
  const app = buildDaemonApp(cfg, service, Date.now(), { timeline: [] })
  const response = await app.request(`/session/${runtime.rootId}/prompt_async`, {
    method: 'POST', headers: {
      'content-type': 'application/json',
      'X-Kortix-User-Context': signTestUserContext({ userId: 'synthetic-user', sandboxId: input.sessionId, sandboxRole: 'owner' }, env.KORTIX_TOKEN),
    },
    body: JSON.stringify({ model: { providerID: 'kortix', modelID: 'test-model' }, parts: [{ type: 'text', text: 'Finish this short turn.' }] }),
  })
  assert.equal(response.status, 204)
  const settled = await ended.promise
  assert.equal(model.bodies.length, 1)
  console.log(JSON.stringify({ complete: true, settled, messageId, rootId: runtime.rootId }))
} finally {
  await stopSessionLogJournal()
  await service.lifecycle.stop()
  model.stop()
  await rm(workspace, { recursive: true, force: true })
}
