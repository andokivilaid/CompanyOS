import * as timers from 'node:timers/promises'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { relayTurnBegin, relayTurnEnd, resetTurnBeginRelaysForTests, turnEndAfterBegin } from '@/harness/shared/turn-relay'
import { resetWorkspaceRouteMemory } from '@/lib/kortix-api/workspace-routes'
import { resetSessionTokenHealthForTests } from '@/lib/kortix-api/session-token-health'

const keys = ['KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'KORTIX_TOKEN', 'KORTIX_API_URL'] as const
let saved: Record<string, string | undefined>
let server: ReturnType<typeof Bun.serve> | undefined
let sleep: ReturnType<typeof spyOn>

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.KORTIX_PROJECT_ID = 'project-test'
  process.env.KORTIX_SESSION_ID = 'session-test'
  process.env.KORTIX_TOKEN = 'token-test'
  resetTurnBeginRelaysForTests()
  resetWorkspaceRouteMemory()
  resetSessionTokenHealthForTests()
  const realSleep = Bun.sleep
  sleep = spyOn(Bun, 'sleep').mockImplementation((ms) => realSleep(typeof ms === 'number' ? Math.min(ms, 10) : ms))
})
afterEach(() => {
  sleep.mockRestore()
  server?.stop(true)
  resetTurnBeginRelaysForTests()
  resetWorkspaceRouteMemory()
  resetSessionTokenHealthForTests()
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

for (const outcome of ['adopted', 'known_message', 'open_turn_exists', 'refused']) {
  test(`an early no_active_turn reconciles only a late adopted begin (${outcome})`, async () => {
    const release = Promise.withResolvers<void>()
    const received = Promise.withResolvers<void>()
    const posts: string[] = []
    let active = false
    let closes = 0
    server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const body = await request.json() as { kind: string; turn_message_id: string }
        expect(body.turn_message_id).toBe('msg_finished')
        posts.push(body.kind)
        if (body.kind === 'turn_begin') {
          received.resolve()
          await release.promise
          if (outcome === 'refused') return new Response('refused', { status: 403 })
          active = outcome === 'adopted'
          return Response.json({ ok: true, outcome })
        }
        const completion = active ? 'closed' : 'no_active_turn'
        if (active) closes++
        active = false
        release.resolve()
        return Response.json({ ok: true, turn_completion: { outcome: completion } })
      },
    })
    process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
    const order = turnEndAfterBegin()
    order.begin('msg_finished', relayTurnBegin('root-test', 'msg_finished'))
    await received.promise
    await order.end('msg_finished')
    const frame = { runtimeSessionId: 'root-test', messageId: 'msg_finished', status: 'idle' } as const
    const first = relayTurnEnd(frame)
    const duplicate = relayTurnEnd(frame)
    expect(duplicate).toBe(first)
    expect(await first).toBe(true)
    expect(active).toBe(false)
    expect(closes).toBe(outcome === 'adopted' ? 1 : 0)
    expect(posts).toEqual(outcome === 'adopted' ? ['turn_begin', 'end', 'end'] : ['turn_begin', 'end'])
  })
}


test('ordered and missing begins send one terminal request; another runtime cannot delay it', async () => {
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const ends: string[] = []
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as { kind: string; runtime_session_id: string }
    if (body.kind === 'turn_begin') {
      if (body.runtime_session_id === 'other-root') {
        received.resolve()
        await release.promise
      }
      return Response.json({ ok: true, outcome: 'adopted' })
    }
    ends.push(body.runtime_session_id)
    return Response.json({ ok: true, turn_completion: { outcome: body.runtime_session_id === 'ordered' ? 'closed' : 'no_active_turn' } })
  } })
  process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
  await relayTurnBegin('ordered', 'same-message')
  expect(await relayTurnEnd({ runtimeSessionId: 'ordered', messageId: 'same-message', status: 'idle' })).toBe(true)
  const unrelated = relayTurnBegin('other-root', 'same-message')
  await received.promise
  try {
    expect(await relayTurnEnd({ runtimeSessionId: 'missing', messageId: 'same-message', status: 'idle' })).toBe(true)
    expect(ends).toEqual(['ordered', 'missing'])
  } finally {
    release.resolve()
    await unrelated
  }
})

test('a hung begin leaves an early no_active_turn unsettled at the bounded deadline', async () => {
  const deadline = spyOn(timers, 'setTimeout').mockResolvedValue(null)
  const received = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let ends = 0
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as { kind: string }
    if (body.kind === 'turn_begin') {
      received.resolve()
      await release.promise
      return new Response('refused', { status: 403 })
    }
    ends++
    return Response.json({ ok: true, turn_completion: { outcome: 'no_active_turn' } })
  } })
  process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
  const begin = relayTurnBegin('hung', 'message')
  await received.promise
  try {
    expect(await relayTurnEnd({ runtimeSessionId: 'hung', messageId: 'message', status: 'idle' })).toBe(false)
    expect(ends).toBe(1)
    expect(deadline).toHaveBeenCalledWith(31_000, null, { ref: false })
  } finally {
    deadline.mockRestore()
    release.resolve()
    await begin
  }
})


for (const lost of [false, true]) {
  test(`late adoption reconciliation never re-reads or closes a newer turn (lost=${lost})`, async () => {
    const received = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let ends = 0
    let rereads = 0
    let begins = 0
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const body = await request.json() as { kind: string; turn_message_id: string }
      expect(body.turn_message_id).toBe('finished')
      if (body.kind === 'turn_begin') {
        received.resolve()
        await release.promise
        begins++
        if (lost && begins === 1) return new Response('response lost', { status: 502 })
        return Response.json({ ok: true, outcome: lost ? 'known_message' : 'adopted' })
      }
      ends++
      release.resolve()
      return Response.json({ ok: true, turn_completion: { outcome: ends === 1 ? 'no_active_turn' : 'identity_mismatch' } })
    } })
    process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
    const begin = relayTurnBegin('root', 'finished')
    await received.promise
    expect(await relayTurnEnd({ runtimeSessionId: 'root', messageId: 'finished', status: 'idle' }, {
      reread: async () => { rereads++; return { runtimeSessionId: 'root', messageId: 'newer', status: 'idle' } },
    })).toBe(false)
    await begin
    expect(rereads).toBe(0)
    expect(ends).toBe(5)
  })
}

for (const failure of ['502', 'network', 'refused-retry']) {
  test(`a lost adoption acknowledgement is not treated as a definitive refusal (${failure})`, async () => {
    const received = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const posts: string[] = []
    let active = false
    let begins = 0
    let closes = 0
    let rereads = 0
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      const body = await request.json() as { kind: string; runtime_session_id: string; turn_message_id: string }
      expect(body.runtime_session_id).toBe('lost-root')
      expect(body.turn_message_id).toBe('finished')
      posts.push(body.kind)
      if (body.kind === 'turn_begin') {
        begins++
        if (begins === 1) {
          received.resolve()
          await release.promise
          active = true
          return new Response('adoption committed; response lost', { status: 502 })
        }
        if (failure === 'refused-retry') return new Response('refused', { status: 403 })
        return Response.json({ ok: true, outcome: 'known_message' })
      }
      const outcome = active ? 'closed' : 'no_active_turn'
      if (active) closes++
      active = false
      release.resolve()
      return Response.json({ ok: true, turn_completion: { outcome } })
    } })
    process.env.KORTIX_API_URL = `http://127.0.0.1:${server.port}`
    const realFetch = globalThis.fetch
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const response = await realFetch(input, init)
      if (failure === 'network' && response.status === 502) throw new TypeError('response lost')
      return response
    }, { preconnect: realFetch.preconnect }))
    try {
      const begin = relayTurnBegin('lost-root', 'finished')
      await received.promise
      const frame = { runtimeSessionId: 'lost-root', messageId: 'finished', status: 'idle' } as const
      const end = relayTurnEnd(frame, {
        reread: async () => { rereads++; return { ...frame, messageId: 'newer' } },
      })
      expect(relayTurnEnd(frame)).toBe(end)
      const refused = failure === 'refused-retry'
      expect(await end).toBe(!refused)
      await begin
      expect(active).toBe(refused)
      expect(closes).toBe(refused ? 0 : 1)
      expect(rereads).toBe(0)
      expect(posts).toEqual(refused ? ['turn_begin', 'end', 'turn_begin'] : ['turn_begin', 'end', 'turn_begin', 'end'])
    } finally {
      fetch.mockRestore()
      release.resolve()
    }
  })
}
