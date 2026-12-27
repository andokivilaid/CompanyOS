import { describe, expect, test } from 'bun:test'
import { loadPiEnvironment } from './config'

describe('piModelSilenceMs', () => {
  test('a silent model call is retried after 3 min by default', () => {
    expect(loadPiEnvironment({}).piModelSilenceMs).toBe(3 * 60_000)
  })

  test('it is never longer than the no-progress limit, and can be set', () => {
    expect(loadPiEnvironment({ KORTIX_PI_NO_PROGRESS_MS: '100' }).piModelSilenceMs).toBe(100)
    expect(loadPiEnvironment({ KORTIX_PI_MODEL_SILENCE_MS: '5000' }).piModelSilenceMs).toBe(5000)
  })
})
