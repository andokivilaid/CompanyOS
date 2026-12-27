/**
 * A model call that sends nothing for `stallMs` fails as a transient error, so
 * `TransientRetry` runs it again.
 *
 * Before, the turn watchdog caught a silent model stream: after 10 min it
 * stopped the whole turn with "The session made no progress. Please try
 * again." and nothing retried. The gateway's keep-alives keep a silent upstream
 * open for up to 90 min, so pi is the only side that sees the stall.
 *
 * A model can also get stuck writing blank text inside a tool call's arguments,
 * without end. Every blank piece is an event, so the silence timer never fires:
 * the call hung until the provider cut it after 15 min. More than
 * `BLANK_ARGUMENT_CHARS` blank characters in a row end the call the same way.
 *
 * The failed message reads "… timed out", which `isTransientModelError` retries
 * (TRANSIENT_EXTRA). A stop the caller asked for (`options.signal`) stays an
 * abort and is never retried.
 */
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai'

export interface ModelCallTracker {
  /** A model call started (the turn watchdog stands down) or ended (it re-arms). */
  callStarted(): void
  callEnded(): void
}

/**
 * Blank characters in a row that no tool call needs: a few seconds of a stuck model. Line breaks in
 * a string argument arrive escaped (`\\n`), so real text breaks the run.
 */
const BLANK_ARGUMENT_CHARS = 2_000

export function withModelStallGuard(stream: StreamFn, stallMs: () => number, tracker?: ModelCallTracker): StreamFn {
  return async (model, context, options) => {
    const own = new AbortController()
    const caller = options?.signal
    const forward = () => own.abort(caller?.reason)
    if (caller?.aborted) forward()
    else caller?.addEventListener('abort', forward, { once: true })
    const inner = await stream(model, context, { ...options, signal: own.signal })
    const out = createAssistantMessageEventStream()
    const ms = stallMs()
    let stalled: string | null = null
    let blank = 0
    const stall = (reason: string) => {
      stalled = reason
      own.abort(new Error('model stream stalled'))
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => stall(`The model sent no data for ${Math.round(ms / 1000)} s: the request timed out.`), ms)
    }
    tracker?.callStarted()
    void (async () => {
      let last: AssistantMessage | undefined
      let thrown: unknown
      try {
        arm()
        for await (const event of inner) {
          if (stalled) break
          arm()
          if (event.type === 'toolcall_delta' && event.delta.trim() === '') blank += event.delta.length
          else blank = 0
          if (blank > BLANK_ARGUMENT_CHARS) {
            stall('The model sent only blank text: the request timed out.')
            break
          }
          if ('partial' in event) last = event.partial
          out.push(event)
        }
      } catch (error) {
        thrown = error
      } finally {
        clearTimeout(timer)
        caller?.removeEventListener('abort', forward)
        tracker?.callEnded()
      }
      // A stall wins over whatever the aborted provider stream threw.
      const errorMessage = stalled
        ?? (thrown !== undefined ? (thrown instanceof Error ? thrown.message : String(thrown)) : null)
      if (errorMessage) out.push({ type: 'error', reason: 'error', error: { ...(last ?? emptyAssistant(model)), stopReason: 'error', errorMessage } })
      out.end()
    })()
    return out
  }
}

function emptyAssistant(model: Parameters<StreamFn>[0]): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'error',
    timestamp: Date.now(),
  }
}
