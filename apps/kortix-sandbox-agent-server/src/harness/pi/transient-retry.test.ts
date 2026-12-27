import { describe, expect, test } from 'bun:test'
import { TransientRetry, TURN_RETRY_MAX_ATTEMPTS } from './transient-retry'

const failed = { role: 'assistant', stopReason: 'error', errorMessage: 'socket connection was closed unexpectedly', content: [] } as never
const answered = { role: 'assistant', stopReason: 'toolUse', content: [] } as never
const retry = () => new TransientRetry({ baseDelayMs: 1, contextWindow: () => 100_000, now: () => 0 })

describe('TransientRetry', () => {
  // A long turn that lost its connection once in a while ran out of retries:
  // the count never went back down after a call that worked.
  test('a reply that worked resets the count: only failures in a row use up the retries', () => {
    const r = retry()
    for (let i = 0; i < TURN_RETRY_MAX_ATTEMPTS * 3; i++) {
      const plan = r.plan(failed)
      expect(plan?.attempt).toBe(1)
      r.adopt(plan!.attempt)
      r.succeeded()
    }
  })

  test('failures in a row still stop at the limit', () => {
    const r = retry()
    for (let i = 1; i <= TURN_RETRY_MAX_ATTEMPTS; i++) r.adopt(r.plan(failed)!.attempt)
    expect(r.plan(failed)).toBeNull()
  })

  test('the child loop resets on a reply that worked between two failures', async () => {
    const r = retry()
    let continues = 0
    const agent = {
      state: { messages: [failed] as unknown[] },
      async continue() {
        continues += 1
        // Every continue works once, then loses the connection again, until the 20th.
        agent.state.messages.push(answered, continues < 20 ? failed : answered)
      },
    }
    await r.run(agent as never, async () => {})
    expect(continues).toBe(20)
  })
})
