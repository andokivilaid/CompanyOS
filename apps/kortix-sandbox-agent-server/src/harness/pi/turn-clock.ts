import type { TurnTiming } from '@kortix/api-contract/runtime-relay'

/** The first visible output of a reply. */
export type FirstOutput = NonNullable<TurnTiming['first_output']>

/**
 * The box's share of a turn's time to first output, sent with the turn's end
 * (`TurnEndFrame.timing`) and stored by apps/api (`projects/speed`). Four
 * moments, each taken once per turn:
 *
 *   admitted → started (the turn waited for work already running)
 *            → request left (prompt hooks, images, config, a failed attempt and its retry)
 *            → response headers (the gateway and the provider)
 *            → first visible output (text, reasoning or a tool call)
 *
 * pi-ai 1.4.0 stamps an assistant message's `timestamp` just before its HTTP
 * request and emits `message_start` once the response headers arrived, so
 * both moments come from that one event. An attempt that failed (`stopReason:
 * error`) is not the reply: the retry's message is.
 */
export class TurnClock {
  private startedAt: number | undefined
  private requestAt: number | undefined
  private answeredAt: number | undefined
  private outputAt: number | undefined
  private output: FirstOutput | undefined
  private messageId: string | undefined

  constructor(
    private readonly admittedAt: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** The turn started running. */
  started(): void {
    this.startedAt ??= this.now()
  }

  /** An assistant message started: its request left at `requestAt`; its headers arrived now. */
  replyStarted(message: { timestamp?: number; stopReason?: string }, messageId: string): void {
    if (this.answeredAt !== undefined || this.startedAt === undefined || message.stopReason === 'error') return
    const now = this.now()
    const sent = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : now
    this.requestAt = Math.min(now, Math.max(this.startedAt, sent))
    this.answeredAt = now
    this.messageId = messageId
  }

  /** Visible output of the reply arrived. */
  outputArrived(kind: FirstOutput): void {
    if (this.answeredAt === undefined || this.outputAt !== undefined) return
    this.outputAt = this.now()
    this.output = kind
  }

  /** Snapshot at the native end hook, after persistence and before begin ordering or relay work. */
  ended(): TurnTiming | undefined {
    const timing = this.timing()
    if (!timing) return undefined
    const elapsed = this.outputAt === undefined ? NaN : this.now() - this.outputAt
    return {
      ...timing,
      ...(Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 86_400_000 ? { first_output_to_native_end_ms: elapsed } : {}),
    }
  }

  /** First-output steps; undefined for a turn that never ran. */
  timing(): TurnTiming | undefined {
    if (this.startedAt === undefined) return undefined
    return {
      queue_ms: this.startedAt - this.admittedAt,
      ...(this.requestAt !== undefined ? { prep_ms: this.requestAt - this.startedAt } : {}),
      ...(this.requestAt !== undefined && this.answeredAt !== undefined ? { model_wait_ms: this.answeredAt - this.requestAt } : {}),
      ...(this.answeredAt !== undefined && this.outputAt !== undefined ? { first_output_ms: this.outputAt - this.answeredAt } : {}),
      ...(this.output ? { first_output: this.output } : {}),
      ...(this.messageId ? { first_message_id: this.messageId } : {}),
    }
  }
}

/** The first-output kind of a pi `message_update`, or null when it shows nothing yet. */
export function firstOutputOf(inner: { type: string }): FirstOutput | null {
  if (inner.type === 'text_delta') return 'text'
  if (inner.type === 'thinking_delta') return 'reasoning'
  if (inner.type === 'toolcall_start') return 'tool'
  return null
}
