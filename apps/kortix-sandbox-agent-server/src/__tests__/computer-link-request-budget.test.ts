import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import { createComputerLinkRequester } from '@/services/computer-link/requester'

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

test('computer link accepts a relay answer after the old 15-second caller budget', async () => {
  jest.useFakeTimers()
  // Native AbortSignal.timeout does not use the fake clock. Keep its abort
  // semantics, but schedule the caller's actual budget on that clock.
  spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
    return controller.signal
  })
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign((...[_input, init]: Parameters<typeof fetch>) => new Promise<Response>((resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    setTimeout(() => resolve(Response.json({
      status: 'unavailable', reason: 'computer_offline', message: 'Your computer is offline.',
    })), 16_000)
  }), { preconnect: fetch.preconnect }))
  const requester = createComputerLinkRequester(() => ({ apiUrl: 'http://api.test/v1', sandboxToken: 'test-token' }))
  try {
    const answer = new Promise<string>((resolve) => requester.onUnavailable((value) => resolve(value.reason)))
    requester.request()
    jest.advanceTimersByTime(16_000)
    expect(await answer).toBe('computer_offline')
  } finally {
    requester.stop()
  }
})
