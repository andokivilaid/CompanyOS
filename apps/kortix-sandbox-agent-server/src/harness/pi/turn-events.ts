/**
 * pi's agent events, emitted as Kortix session events
 * (`kortix.transcript.v1`, `@kortix/api-contract/transcript`): the frames the
 * SDK's `narrowChatEvent` reads, the transcript stores, and apps/api relays.
 *
 * Stateful across one turn: parts accumulate, so a text delta emits BOTH the
 * full text so far (`message.part.updated`, transcript only — the store needs
 * the whole string for REST reads) and the append (`message.part.delta`, bus
 * only — the web client paints eagerly off deltas).
 * Putting both on the bus would render the text twice.
 */
import { CLAUDE_AGENT_PROVIDER_ID } from '@kortix/api-contract/claude-agent'
import { CLAUDE_CONNECT_MESSAGE, CLAUDE_RECONNECT_MESSAGE } from './claude/sdk'
import type { AgentEvent, AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage as PiAssistantMessage, Usage } from '@earendil-works/pi-ai'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import type {
  KortixAssistantMessageInfo,
  KortixMessageError,
  KortixSessionEvent,
  KortixToolState,
  RuntimeToolRef,
} from '@kortix/api-contract/transcript'
import { turnErrorCode } from '../shared/turn-relay'
import { isContentFilterStop } from './transient-retry'

export type TurnEventEmission = KortixSessionEvent & {
  /** Fold into the transcript, keep off the bus (the full-text twin of a delta). */
  transcriptOnly?: boolean
}

export interface TurnEventsOptions {
  sessionID: string
  /** Mint the id of the assistant message a turn is about to start. */
  mintMessageId: () => string
  /** The user message this assistant run answers. Read once at message start. */
  parentMessageId: () => string | null
  model: () => { providerID: string; modelID: string }
  /** The agent the running turn runs on. Read once per assistant message. */
  agent: () => string
  workspace: string
  now?: () => number
  /** Out-of-band frame sink for parts reserved outside `translate` (see `toolRef`). */
  publish?: (frame: TurnEventEmission) => void
  /**
   * The retry a failed assistant message gets (transient-retry.ts), or null.
   * A message that will be retried ends without its error, and its run ends in
   * the `retry` status instead of idle: the turn is not over.
   */
  retryPlan?: (message: AgentMessage) => { attempt: number; message: string; next: number } | null
  /**
   * pi compacts the conversation and retries this failed message (a context
   * overflow, or a reply cut by the length limit). Like a retry, the message
   * ends without its error and the run stays busy; `settleRetry` publishes the
   * error when the recovery never came.
   */
  recovers?: (message: AgentMessage) => boolean
}

/** Part ids are stable per (messageId, index). */
const partId = (messageId: string, index: number) => `${messageId}-p${index}`

/** Flatten pi's AgentToolResult into the plain text the UI expects. */
export function toolOutputText(result: unknown): string {
  if (typeof result === 'string') return result
  const blocks = (result as { content?: unknown } | null)?.content
  if (Array.isArray(blocks)) {
    return blocks
      .filter((c): c is { type: 'text'; text: string } => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('')
  }
  return result == null ? '' : JSON.stringify(result)
}

/** A tool call's arguments as the part's `input` object. */
/**
 * A tool part's title: the call's own plain-language `description` when it has one (bash and
 * monitor take one, `agent` too), else the tool's name. Clients show the title on the card, so
 * the person reads what a command does instead of the command.
 */
export function toolTitle(name: string, args: unknown): string {
  const description = args && typeof args === 'object' ? (args as { description?: unknown }).description : undefined
  // The model writes it: one line, no control characters, so a terminal client shows only this title.
  const title = typeof description === 'string' ? description.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : ''
  return title || name
}

function toolInput(args: unknown): { [key: string]: unknown } {
  return args && typeof args === 'object' && !Array.isArray(args) ? (args as { [key: string]: unknown }) : {}
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** The usage and placement fields of an assistant message's `info`. */
export function assistantInfoFields(
  usage: Usage | undefined,
  options: { agent: string; workspace: string },
): Pick<KortixAssistantMessageInfo, 'agent' | 'mode' | 'path' | 'cost' | 'tokens'> {
  return {
    agent: options.agent,
    mode: options.agent,
    path: { cwd: options.workspace, root: options.workspace },
    cost: finiteNumber(usage?.cost?.total),
    tokens: {
      input: finiteNumber(usage?.input),
      output: finiteNumber(usage?.output),
      reasoning: finiteNumber(usage?.reasoning),
      cache: { read: finiteNumber(usage?.cacheRead), write: finiteNumber(usage?.cacheWrite) },
    },
  }
}

/** The HTTP status pi-ai puts first in a provider error's text (`"429: …"`, `"402 Payment Required"`). */
function errorStatus(text: string | null): number | undefined {
  const match = text ? /^([45]\d\d)\b/.exec(text) : null
  return match ? Number(match[1]) : undefined
}

/**
 * Gateway codes that a person fixes on the provider's account in Models: a
 * missing or refused key, an expired login, a provider account with no funds.
 */
const PROVIDER_ACCOUNT_CODES = new Set([
  'provider_not_connected',
  'provider_key_rejected',
  'provider_reauth_required',
  'provider_payment_required',
])
/** Gateway codes for a rate limit or a pool at rest: retry later. */
const RATE_LIMIT_CODES = new Set(['provider_pool_rate_limited', 'model_busy', 'upstream_rate_limited'])

type GatewayEnvelope = { code?: string; provider?: string; model?: string }

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

/**
 * The LLM gateway's error envelope in pi's error text. pi-ai writes an OpenAI
 * SDK error as `"<status>: <error JSON>"`, and the gateway's body carries
 * `code`, `provider` and the models (`gatewayErrorBody`, `providerClientErrorBody`).
 */
export function gatewayEnvelope(detail: string | null): GatewayEnvelope | null {
  if (!detail) return null
  const start = detail.indexOf('{')
  const end = detail.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(detail.slice(start, end + 1))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const outer = parsed as Record<string, unknown>
  const body = outer.error && typeof outer.error === 'object' ? (outer.error as Record<string, unknown>) : outer
  const code = text(body.code) ?? text(body.type)
  if (!code) return null
  return {
    code,
    provider: text(body.provider),
    model: text(body.resolved_model) ?? text(body.requested_model),
  }
}

/** The provider a gateway model id names (`anthropic/claude-x` → `anthropic`), or undefined. */
function providerOfModel(model: string | undefined): string | undefined {
  const slash = model?.indexOf('/') ?? -1
  return slash > 0 ? model!.slice(0, slash) : undefined
}

/** The `error` of a terminal pi assistant message, with its `TurnErrorCode`, or undefined. */
export function assistantMessageError(
  message: Pick<PiAssistantMessage, 'stopReason' | 'errorMessage' | 'rawStopReason'> & { provider?: string; model?: string },
): KortixMessageError | undefined {
  const detail = typeof message.errorMessage === 'string' && message.errorMessage.trim() ? message.errorMessage.trim() : null
  // A Claude subscription login is missing or Anthropic refused it: the person fixes it in Kortix.
  if (message.stopReason === 'error' && message.provider === CLAUDE_AGENT_PROVIDER_ID && (detail === CLAUDE_CONNECT_MESSAGE || detail === CLAUDE_RECONNECT_MESSAGE)) {
    return { name: 'ProviderAuthError', data: { providerID: CLAUDE_AGENT_PROVIDER_ID, message: detail }, code: 'auth' }
  }
  if (message.stopReason === 'aborted') {
    return { name: 'MessageAbortedError', data: { message: detail ?? 'The message was aborted' }, code: 'aborted' }
  }
  if (message.stopReason === 'length')
    return {
      name: 'MessageOutputLengthError',
      data: { message: 'The answer reached the model output limit and was cut off. Ask for the rest, or narrow the request.' },
      code: 'output_length',
    }
  if (message.stopReason !== 'error') return undefined
  if (isContentFilterStop(message)) {
    return {
      name: 'ContentFilterError',
      data: { message: `The model provider's content filter stopped this reply (${message.rawStopReason}). It is not retried automatically.` },
      code: 'content_filter',
    }
  }
  // pi-ai's own provider patterns; with no context window it reads only the error text.
  if (isContextOverflow(message as PiAssistantMessage)) {
    return { name: 'ContextOverflowError', data: { message: detail ?? 'The conversation is too long for the model' }, code: 'context_length' }
  }
  const statusCode = errorStatus(detail)
  // A gateway refusal that the person fixes in Models (a key the provider
  // refused, no key, an expired login, a provider account with no funds) is a
  // provider error that names its provider: the chat row links to it. The text
  // stays whole, so a client still reads the envelope from it.
  const envelope = gatewayEnvelope(detail)
  if (envelope?.code && PROVIDER_ACCOUNT_CODES.has(envelope.code)) {
    const providerID = envelope.provider || providerOfModel(envelope.model) || providerOfModel(message.model)
    if (providerID) return { name: 'ProviderAuthError', data: { providerID, message: detail! }, code: 'auth' }
  }
  if (envelope?.code && RATE_LIMIT_CODES.has(envelope.code)) {
    return {
      name: 'UnknownError',
      data: { message: detail!, ...(statusCode ? { statusCode } : {}) },
      code: 'rate_limit',
    }
  }
  return {
    name: 'UnknownError',
    data: { message: detail ?? 'The model request failed', ...(statusCode ? { statusCode } : {}) },
    code: turnErrorCode({ statusCode }),
  }
}

export class PiTurnEvents {
  private readonly now: () => number
  private currentMessageId = ''
  /** The id the next assistant message takes, minted when its model request leaves (`reserveMessageId`). */
  private reservedMessageId: string | null = null
  private currentParentId: string | null = null
  private currentCreatedAt = 0
  private partCount = 0
  private textIndex = new Map<string, number>()
  private accum = new Map<string, string>()
  private partStartedAt = new Map<string, number>()
  private toolIndex = new Map<string, { partId: string; name: string; input: unknown; startedAt: number; endedAt?: number }>()
  /** The last assistant message of this run failed and will be retried. */
  private retrying: { attempt: number; message: string; next: number } | null = null
  /** The error withheld from a message pi is about to recover from. */
  private withheld: KortixMessageError | null = null
  private announced = false
  /** The finished info of the last assistant message, without its error. */
  private lastInfo: KortixAssistantMessageInfo | null = null

  constructor(private readonly opts: TurnEventsOptions) {
    this.now = opts.now ?? (() => Date.now())
  }

  /**
   * The tool part a pi tool call maps to (for permission/question `tool` refs).
   *
   * A permission prompt fires from `beforeToolCall`, which can run BEFORE pi
   * emits `tool_execution_start`; naming the tool here reserves the part so
   * the product attaches the prompt to the card it will render. The later
   * start event reuses the reservation.
   */
  toolRef(toolCallId: string, tool?: { name: string; args: unknown }): RuntimeToolRef | undefined {
    let entry = this.toolIndex.get(toolCallId)
    if (!entry && tool && this.currentMessageId) {
      entry = { partId: partId(this.currentMessageId, this.partCount++), name: tool.name, input: tool.args, startedAt: this.now() }
      this.toolIndex.set(toolCallId, entry)
      this.opts.publish?.(this.toolPart(entry.partId, toolCallId, entry.name, { status: 'running', input: toolInput(entry.input), title: toolTitle(entry.name, entry.input), time: { start: entry.startedAt } }))
    }
    return entry ? { messageID: this.currentMessageId, callID: toolCallId } : undefined
  }

  get messageId(): string {
    return this.currentMessageId
  }

  /**
   * The id of the assistant message the next model request produces, known before the request
   * leaves so the gateway can log it (`x-kortix-message-id`). The next `message_start` takes it.
   * A request that never starts a message leaves it for the next one: one id, never two messages.
   */
  reserveMessageId(): string {
    return (this.reservedMessageId ??= this.opts.mintMessageId())
  }

  translate(event: AgentEvent): TurnEventEmission[] {
    const sessionID = this.opts.sessionID
    switch (event.type) {
      case 'agent_start':
        this.retrying = null
        this.withheld = null
        this.announced = false
        return [{ type: 'session.status', properties: { sessionID, status: { type: 'busy' } } }]

      case 'message_start': {
        // Only ASSISTANT messages translate: the runtime publishes the user
        // message itself at admission, and pi's toolResult messages are carried
        // as tool PARTS on the assistant message.
        if (event.message.role !== 'assistant') return []
        this.toolIndex.clear()
        this.textIndex.clear()
        this.accum.clear()
        this.partStartedAt.clear()
        this.partCount = 0
        this.currentMessageId = this.reservedMessageId ?? this.opts.mintMessageId()
        this.reservedMessageId = null
        this.currentParentId = this.opts.parentMessageId()
        this.currentCreatedAt = this.now()
        return [{ type: 'message.updated', properties: { sessionID, info: this.assistantInfo(event.message) } }]
      }

      case 'message_update': {
        const inner = event.assistantMessageEvent
        if (inner.type === 'text_start' || inner.type === 'text_delta' || inner.type === 'text_end') {
          const key = `text:${inner.contentIndex}`
          if (!this.textIndex.has(key)) this.textIndex.set(key, this.partCount++)
          const id = partId(this.currentMessageId, this.textIndex.get(key)!)
          const prev = this.accum.get(id) ?? ''
          const next = inner.type === 'text_delta' ? prev + inner.delta : inner.type === 'text_end' ? inner.content : prev
          this.accum.set(id, next)
          return this.textFrames({ id, partType: 'text', full: next, delta: inner.type === 'text_delta' ? inner.delta : null })
        }
        if (inner.type === 'thinking_start' || inner.type === 'thinking_delta' || inner.type === 'thinking_end') {
          const key = `think:${inner.contentIndex}`
          if (!this.textIndex.has(key)) this.textIndex.set(key, this.partCount++)
          const id = partId(this.currentMessageId, this.textIndex.get(key)!)
          const start = this.partStartedAt.get(id) ?? this.now()
          this.partStartedAt.set(id, start)
          const prev = this.accum.get(id) ?? ''
          const next = inner.type === 'thinking_delta' ? prev + inner.delta : inner.type === 'thinking_end' ? inner.content : prev
          this.accum.set(id, next)
          return this.textFrames({
            id,
            partType: 'reasoning',
            full: next,
            delta: inner.type === 'thinking_delta' ? inner.delta : null,
            time: { start, ...(inner.type === 'thinking_end' ? { end: this.now() } : {}) },
          })
        }
        return []
      }

      case 'tool_execution_start': {
        const reserved = this.toolIndex.get(event.toolCallId)
        const id = reserved?.partId ?? partId(this.currentMessageId, this.partCount++)
        const startedAt = reserved?.startedAt ?? this.now()
        this.toolIndex.set(event.toolCallId, { partId: id, name: event.toolName, input: event.args, startedAt })
        return [this.toolPart(id, event.toolCallId, event.toolName, { status: 'running', input: toolInput(event.args), title: toolTitle(event.toolName, event.args), time: { start: startedAt } })]
      }

      case 'tool_execution_update': {
        const t = this.toolIndex.get(event.toolCallId)
        if (!t || t.endedAt !== undefined) return []
        // Partial `details` ride along as metadata: a task part names its child session while it runs.
        const details = (event.partialResult as { details?: unknown } | null)?.details
        const partial = details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string, unknown>) : {}
        return [
          this.toolPart(t.partId, event.toolCallId, t.name, {
            status: 'running',
            input: toolInput(t.input),
            title: toolTitle(t.name, t.input),
            metadata: { ...partial, output: toolOutputText(event.partialResult) },
            time: { start: t.startedAt },
          }),
        ]
      }

      case 'tool_execution_end': {
        const t = this.toolIndex.get(event.toolCallId)
        if (!t) return []
        const output = toolOutputText(event.result)
        const endedAt = this.now()
        t.endedAt = endedAt
        const details = (event.result as { details?: unknown } | null)?.details
        const metadata = details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string, unknown>) : {}
        return [
          this.toolPart(
            t.partId,
            event.toolCallId,
            t.name,
            event.isError
              ? { status: 'error', input: toolInput(t.input), error: output, time: { start: t.startedAt, end: endedAt } }
              : { status: 'completed', input: toolInput(t.input), output, title: toolTitle(t.name, t.input), metadata, time: { start: t.startedAt, end: endedAt } },
          ),
        ]
      }

      case 'message_end': {
        if (event.message.role !== 'assistant') return []
        this.retrying = (event.message as PiAssistantMessage).stopReason === 'error' ? (this.opts.retryPlan?.(event.message) ?? null) : null
        const failure = this.retrying ? undefined : assistantMessageError(event.message)
        this.withheld = failure && failure.code !== 'aborted' && this.opts.recovers?.(event.message) ? failure : null
        if (this.withheld) this.retrying = { attempt: 1, message: 'Compacting the conversation to continue.', next: this.now() }
        const error = this.withheld ? undefined : failure
        this.lastInfo = { ...this.assistantInfo(event.message), time: { created: this.currentCreatedAt, completed: this.now() } }
        const out: TurnEventEmission[] = [{ type: 'message.updated', properties: { sessionID, info: { ...this.lastInfo, ...(error ? { error } : {}) } } }]
        if (error && event.message.stopReason !== 'aborted') out.push({ type: 'session.error', properties: { sessionID, error } })
        return out
      }

      case 'agent_end': {
        const retrying = this.retrying
        this.retrying = null
        if (retrying) {
          this.announced = true
          return [{ type: 'session.status', properties: { sessionID, status: { type: 'retry', ...retrying } } }]
        }
        return this.idleFrames()
      }

      default:
        return []
    }
  }

  /**
   * A run announced a retry that never started (aborted in the backoff): the
   * frames that end the run for good. Empty when no retry is pending.
   */
  settleRetry(): TurnEventEmission[] {
    if (!this.announced) return []
    this.announced = false
    const error = this.withheld
    this.withheld = null
    if (!error) return this.idleFrames()
    const sessionID = this.opts.sessionID
    return [
      { type: 'message.updated', properties: { sessionID, info: { ...this.lastInfo!, error } } },
      { type: 'session.error', properties: { sessionID, error } },
      ...this.idleFrames(),
    ]
  }

  private idleFrames(): TurnEventEmission[] {
    const sessionID = this.opts.sessionID
    return [
      { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
      { type: 'session.idle', properties: { sessionID } },
    ]
  }

  private assistantInfo(message: AgentMessage): KortixAssistantMessageInfo {
    const assistant = message as PiAssistantMessage
    const model = this.opts.model()
    return {
      id: this.currentMessageId,
      role: 'assistant',
      sessionID: this.opts.sessionID,
      ...(this.currentParentId ? { parentID: this.currentParentId } : {}),
      time: { created: this.currentCreatedAt },
      modelID: model.modelID,
      providerID: model.providerID,
      ...assistantInfoFields(assistant.usage, { agent: this.opts.agent(), workspace: this.opts.workspace }),
    }
  }

  private textFrames(input: {
    id: string
    partType: 'text' | 'reasoning'
    full: string
    delta: string | null
    time?: { start: number; end?: number }
  }): TurnEventEmission[] {
    const sessionID = this.opts.sessionID
    const base = { id: input.id, messageID: this.currentMessageId, sessionID, text: input.full }
    const snapshot: TurnEventEmission = {
      type: 'message.part.updated',
      properties: {
        sessionID,
        time: this.now(),
        part:
          input.partType === 'reasoning'
            ? { ...base, type: 'reasoning', time: input.time ?? { start: this.now() } }
            : { ...base, type: 'text', ...(input.time ? { time: input.time } : {}) },
      },
    }
    if (!input.delta) return [snapshot]
    return [
      { ...snapshot, transcriptOnly: true },
      {
        type: 'message.part.delta',
        properties: { sessionID, messageID: this.currentMessageId, partID: input.id, field: 'text', delta: input.delta },
      },
    ]
  }

  /** `callID` is pi's tool call id, the one the model sent and the session log's `call_id`. */
  private toolPart(id: string, callID: string, tool: string, state: KortixToolState): TurnEventEmission {
    const sessionID = this.opts.sessionID
    return {
      type: 'message.part.updated',
      properties: {
        sessionID,
        time: this.now(),
        part: { id, messageID: this.currentMessageId, sessionID, type: 'tool', tool, callID, state },
      },
    }
  }
}
