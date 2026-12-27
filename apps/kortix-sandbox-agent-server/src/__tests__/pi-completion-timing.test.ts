/** Real native Pi, loopback model/journal/terminal peers; manual clocks and independent holds. */
import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TurnStreamRelayBodySchema, type TurnTiming } from '@kortix/api-contract/runtime-relay'
import { SessionLogJournalRequestSchema } from '@kortix/api-contract/session-log'
import { buildDaemonApp } from '@/app/server'
import { loadConfig } from '@/harness/harness'
import { requirePiConfig } from '@/harness/pi/config'
import { createPiHarnessService, type PiHarnessService } from '@/harness/pi/service'
import { createPiSessionLogPort } from '@/harness/pi/session-log'
import { resetSessionLogJournalForTests, startSessionLogJournal } from '@/harness/shared/session-log-journal'
import { relayTurnEnd, turnEndAfterBegin } from '@/harness/shared/turn-relay'
import { resetSessionTokenHealthForTests } from '@/lib/kortix-api/session-token-health'
import { resetWorkspaceRouteMemory } from '@/lib/kortix-api/workspace-routes'
import { resetKortixEventBusForTests } from '@/services/event-bus/kortix-event-bus'
import { signTestUserContext } from './helpers/daemon-test-app'

const envKeys = ['HOME', 'KORTIX_API_URL', 'KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'KORTIX_TOKEN', 'KORTIX_MANAGED_SKILLS_DIR']
const saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
const servers: Array<{ stop(close?: boolean): void }> = []
let service: PiHarnessService | undefined
let dir: string | undefined
const restores: Array<() => void> = []
const releases: Array<() => void> = []
const relays: Promise<boolean>[] = []

afterEach(async () => {
  releases.splice(0).forEach(release => release())
  await service?.lifecycle.stop()
  await Promise.all(relays.splice(0))
  restores.splice(0).forEach(restore => restore())
  resetSessionLogJournalForTests()
  service = undefined
  servers.splice(0).forEach(server => server.stop(true))
  if (dir) rmSync(dir, { recursive: true, force: true })
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  resetSessionTokenHealthForTests()
  resetWorkspaceRouteMemory()
  resetKortixEventBusForTests()
})

for (const hold of ['native', 'begin', 'journal', 'terminal', 'none'] as const) {
  test(`only the ${hold} hold belongs to its completion interval`, async () => {
    resetSessionTokenHealthForTests()
    resetWorkspaceRouteMemory()
    resetKortixEventBusForTests()
    let wall = 10_000
    let monotonic = 1_000
    const date = spyOn(Date, 'now').mockImplementation(() => wall)
    const perf = spyOn(performance, 'now').mockImplementation(() => monotonic)
    restores.push(() => date.mockRestore(), () => perf.mockRestore())
    const order = turnEndAfterBegin()
    const beginRelease = Promise.withResolvers<void>()
    const nativeEnded = Promise.withResolvers<void>()
    const nativeRelease = Promise.withResolvers<void>()
    const firstOutput = Promise.withResolvers<void>()
    const journalRelease = Promise.withResolvers<void>()
    const journalEntered = Promise.withResolvers<void>()
    const terminalRelease = Promise.withResolvers<void>()
    const terminalEntered = Promise.withResolvers<void>()
    const relayed = Promise.withResolvers<boolean>()
    releases.push(() => beginRelease.resolve(), () => nativeRelease.resolve(), () => journalRelease.resolve(), () => terminalRelease.resolve())
    const ends: Array<{ timing?: TurnTiming; finalText?: string }> = []
    const posts: Array<{ timing?: TurnTiming; text?: string; kind: string }> = []
    const stored: string[] = []
    let completed = false
    const pendingRelays: Promise<boolean>[] = []
    const peer = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (!path.endsWith('/turn-stream') && !path.endsWith('/log/journal')) return new Response('not found', { status: 404 })
        expect(req.headers.get('authorization')).toBe('Bearer timing-token')
        if (path.endsWith('/turn-stream')) {
          const body = TurnStreamRelayBodySchema.parse(await req.json())
          posts.push(body)
          terminalEntered.resolve()
          await terminalRelease.promise
          return Response.json({ ok: true, turn_completion: { outcome: 'closed' } })
        }
        const body = SessionLogJournalRequestSchema.parse(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await req.arrayBuffer())))))
        journalEntered.resolve()
        await journalRelease.promise
        stored.push(...body.puts.filter(put => put.message.role === 'assistant').flatMap(put => put.message.blocks).filter(block => block.type === 'text').map(block => block.text))
        return Response.json({ acked: [...body.puts.map(put => ({ message_id: put.message.message_id, rev: put.rev })), ...body.tombstones] })
      },
    })
    servers.push(peer)
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    let calls = 0
    const model = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === 'GET') return Response.json({ models: { 'test-model': { name: 'Test', limit: { context: 64_000, output: 4_096 } } } })
        await req.json()
        calls++
        if (calls > 1) return new Response(chunk({ role: 'assistant', content: '' }) + chunk({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(chunk({ role: 'assistant', content: 'Alpha ' })))
            await nativeRelease.promise
            controller.enqueue(new TextEncoder().encode(chunk({ content: 'Beta' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'))
            controller.close()
          },
        }), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    servers.push(model)
    dir = mkdtempSync(join(tmpdir(), 'pi-completion-'))
    Object.assign(process.env, { HOME: dir, KORTIX_API_URL: `http://127.0.0.1:${peer.port}`, KORTIX_PROJECT_ID: 'timing-project', KORTIX_SESSION_ID: 'timing-session', KORTIX_TOKEN: 'timing-token', KORTIX_MANAGED_SKILLS_DIR: join(dir, 'absent') })
    const env = {
      ...process.env,
      KORTIX_HARNESS: 'pi', KORTIX_MODEL: 'kortix/test-model', KORTIX_LLM_BASE_URL: `http://127.0.0.1:${model.port}/v1/llm`,
      KORTIX_PI_STATE_DIR: join(dir, '.state'), KORTIX_PI_AGENT_DIR: join(dir, '.agent'), KORTIX_PI_PACKAGES_DIR: join(dir, '.packages'),
      KORTIX_PROJECT_AUTO_CLONE: '0', KORTIX_WORKSPACE: dir, KORTIX_PROJECT_TARGET: dir,
    }
    const cfg = requirePiConfig(loadConfig(env))
    service = createPiHarnessService(cfg, undefined, { env, hooks: {
      onTurnBegin(turn) { order.begin(turn.messageId, beginRelease.promise) },
      onFrame(frame) {
        if (frame.type === 'message.part.delta') firstOutput.resolve()
      },
      onTurnEnd(turn) {
        ends.push(turn)
        nativeEnded.resolve()
        const pending = order.end(turn.messageId).then(() => relayTurnEnd({ runtimeSessionId: turn.rootId, messageId: turn.messageId, status: turn.status, timing: turn.timing, finalText: turn.finalText })).then(result => {
          completed = true
          relayed.resolve(result)
          return result
        })
        pendingRelays.push(pending)
        relays.push(pending)
      },
    } })
    await service.lifecycle.start()
    const runtime = service.runtime()
    if (!runtime) throw new Error('runtime did not start')
    const journal = startSessionLogJournal(createPiSessionLogPort(() => runtime.sessionLogSnapshot()), { generation: 1 })
    const app = buildDaemonApp(cfg, service, wall, { timeline: [] })
    const context = signTestUserContext({ userId: 'timing-user', sandboxId: 'timing-box', sandboxRole: 'owner' }, 'timing-token')
    const response = await app.request(`/kortix/runtime/sessions/${runtime.rootId}/prompt`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-Kortix-User-Context': context },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'Reply Alpha Beta.' }] }),
    })
    expect(response.status).toBe(202)
    await firstOutput.promise
    expect(ends).toHaveLength(0)
    if (hold === 'native') wall += 330
    nativeRelease.resolve()
    await nativeEnded.promise
    expect(posts).toHaveLength(0)
    if (hold === 'begin') { wall += 550; monotonic += 550 }
    beginRelease.resolve()
    await journalEntered.promise
    expect(posts).toHaveLength(0)
    if (hold === 'journal') monotonic += 770
    journalRelease.resolve()
    await terminalEntered.promise
    expect(posts).toHaveLength(1)
    const timing = posts[0]?.timing
    expect(timing).toMatchObject({ queue_ms: 0, prep_ms: 0, model_wait_ms: 0, first_output_ms: 0, first_output: 'text', first_output_to_native_end_ms: hold === 'native' ? 330 : 0, journal_flush_wait_ms: hold === 'journal' ? 770 : 0 })
    expect(ends[0]?.timing).not.toHaveProperty('journal_flush_wait_ms')
    expect(ends[0]?.finalText).toBe('Alpha Beta')
    expect(posts[0]?.text).toBe('Alpha Beta')
    expect(stored.join('')).toBe('Alpha Beta')
    expect(journal?.clean).toBe(true)
    expect(completed).toBe(false)
    if (hold === 'terminal') { wall += 990; monotonic += 990 }
    terminalRelease.resolve()
    expect(await relayed.promise).toBe(true)
    expect(calls).toBe(1)
    // An empty model response on the next prompt has no first-output marker.
    const next = runtime.admit({ text: 'Reply without content.', files: [] })
    await next.done
    await Promise.all(pendingRelays)
    expect(ends).toHaveLength(2)
    expect(ends[1]?.timing).not.toHaveProperty('first_output_to_native_end_ms')
    expect(ends[1]?.timing).not.toHaveProperty('first_output_ms')
    expect(calls).toBe(3) // The existing empty-reply guard asks the model once more.
    expect(posts).toHaveLength(2)
  }, 15_000)
}
