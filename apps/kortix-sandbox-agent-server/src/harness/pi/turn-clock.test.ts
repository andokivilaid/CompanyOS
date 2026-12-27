import { describe, expect, test } from 'bun:test'
import { TurnClock, firstOutputOf } from './turn-clock'

/** A clock the test moves by hand. */
function fakeClock(startMs: number) {
  let nowMs = startMs
  return { now: () => nowMs, advance: (ms: number) => (nowMs += ms) }
}

describe('TurnClock', () => {
  test('splits a turn into queue, prep, model wait and first output', () => {
    const clock = fakeClock(1_000)
    const turn = new TurnClock(clock.now(), clock.now)
    clock.advance(40) // waits for work already running
    turn.started()
    clock.advance(300) // prompt hooks, images, context
    const requestAt = clock.now()
    clock.advance(900) // the gateway and the provider
    turn.replyStarted({ timestamp: requestAt }, 'msg_reply')
    clock.advance(250)
    turn.outputArrived('reasoning')
    clock.advance(500)
    turn.outputArrived('text')

    expect(turn.timing()).toEqual({
      queue_ms: 40,
      prep_ms: 300,
      model_wait_ms: 900,
      first_output_ms: 250,
      first_output: 'reasoning',
      first_message_id: 'msg_reply',
    })
  })

  test('native end measures after first output without changing first-output steps', () => {
    const clock = fakeClock(1_000)
    const turn = new TurnClock(clock.now(), clock.now)
    turn.started()
    turn.replyStarted({ timestamp: clock.now() }, 'msg_reply')
    clock.advance(10)
    turn.outputArrived('text')
    const first = turn.timing()
    clock.advance(330)
    expect(turn.ended()).toEqual({ ...first, first_output_to_native_end_ms: 330 })
    expect(turn.timing()).toEqual(first)
    const next = new TurnClock(clock.now(), clock.now)
    next.started()
    expect(next.ended()).toEqual({ queue_ms: 0 })
  })

  test('native end omits untrustworthy and out-of-range elapsed values', () => {
    const clock = fakeClock(1_000)
    const turn = new TurnClock(clock.now(), clock.now)
    expect(turn.ended()).toBeUndefined()
    turn.started()
    expect(turn.ended()).toEqual({ queue_ms: 0 })
    turn.replyStarted({}, 'msg_reply')
    turn.outputArrived('text')
    for (const ms of [-1, 86_400_001, Number.NaN]) {
      const badClock = fakeClock(0)
      const bad = new TurnClock(0, badClock.now)
      bad.started()
      bad.replyStarted({}, 'msg_reply')
      bad.outputArrived('text')
      badClock.advance(ms)
      expect(bad.ended()).not.toHaveProperty('first_output_to_native_end_ms')
    }
    clock.advance(86_400_000)
    expect(turn.ended()).toHaveProperty('first_output_to_native_end_ms', 86_400_000)
  })

  test('a failed attempt is not the reply: the retry is, and its wait counts as prep', () => {
    const clock = fakeClock(0)
    const turn = new TurnClock(clock.now(), clock.now)
    turn.started()
    const failedAt = clock.now()
    clock.advance(200)
    turn.replyStarted({ timestamp: failedAt, stopReason: 'error' }, 'msg_failed')
    clock.advance(1_000) // retry delay
    const retryAt = clock.now()
    clock.advance(400)
    turn.replyStarted({ timestamp: retryAt }, 'msg_retry')
    turn.outputArrived('tool')

    expect(turn.timing()).toMatchObject({ prep_ms: 1_200, model_wait_ms: 400, first_output_ms: 0, first_message_id: 'msg_retry' })
  })

  test('output before any reply and a turn that never ran report nothing', () => {
    const clock = fakeClock(0)
    const never = new TurnClock(clock.now(), clock.now)
    never.outputArrived('text')
    expect(never.timing()).toBeUndefined()

    const noReply = new TurnClock(clock.now(), clock.now)
    clock.advance(5)
    noReply.started()
    noReply.outputArrived('text')
    expect(noReply.timing()).toEqual({ queue_ms: 5 })
  })

  test('a request stamp outside the turn is clamped into it', () => {
    const clock = fakeClock(10_000)
    const turn = new TurnClock(clock.now(), clock.now)
    turn.started()
    clock.advance(100)
    turn.replyStarted({ timestamp: 1 }, 'msg') // a stamp from before the turn
    expect(turn.timing()).toMatchObject({ prep_ms: 0, model_wait_ms: 100 })
  })
})

test('firstOutputOf names only visible output', () => {
  expect(firstOutputOf({ type: 'text_delta' })).toBe('text')
  expect(firstOutputOf({ type: 'thinking_delta' })).toBe('reasoning')
  expect(firstOutputOf({ type: 'toolcall_start' })).toBe('tool')
  expect(firstOutputOf({ type: 'text_start' })).toBeNull()
})
