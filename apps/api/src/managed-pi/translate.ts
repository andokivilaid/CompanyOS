/**
 * Platinum Managed PI → the Kortix session log (`kortix.session/2`).
 *
 * Managed PI serves a session as messages (`GET /v1/sessions/:id/messages`,
 * and `…/events/stream?view=messages&deltas=true`): one user message, or one
 * model response with its reasoning, text and tool calls, each numbered
 * (`seq`) and versioned (`rev`, the seq of the last event that changed it).
 * Kortix reads `SessionLogMessage`s and the v2 runtime stream (`log.message`,
 * `log.block.delta`, `log.status`, `kortix.turn`). This module maps one onto
 * the other and holds no I/O: the adapter routes (./routes.ts) feed it.
 *
 * The session has one thread, the root, named by the Managed PI session id.
 */
import type {
  SessionLogBlock,
  SessionLogMessage,
  ToolCallBlock,
  ToolResultContent,
  Usage,
} from '@kortix/api-contract/session-log';

// ─── Managed PI shapes (pi-worker messages.ts / protocol.ts) ────────────────

export type MpContent = { type: 'text'; text: string } | { type: string; [k: string]: unknown };

export type MpBlock =
  | MpContent
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool_call';
      id: string;
      name: string;
      input: unknown;
      custom: boolean;
      permission: 'allow' | 'ask';
      status: 'pending' | 'running' | 'completed' | 'error' | 'denied';
      result?: MpContent[];
      deny_message?: string;
    }
  | { type: 'error'; text: string };

export interface MpMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant';
  status: 'streaming' | 'complete' | 'error' | 'interrupted';
  blocks: MpBlock[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  model?: string;
  created_at: string;
  updated_at: string;
  rev: number;
}

// ─── Messages ───────────────────────────────────────────────────────────────

const SCHEMA = { schema: 'kortix.session/2' as const, v: 1 };
const PRODUCER = { harness: 'pi', harness_version: 'managed-pi', adapter_version: '1' };

/** pi's built-in tool names in Kortix's tool kinds; anything else renders as `other`. */
const TOOL_KINDS: Record<string, string> = {
  bash: 'shell',
  read: 'read',
  write: 'write',
  edit: 'edit',
  grep: 'grep',
  find: 'glob',
  ls: 'list',
};

function contentText(c: MpContent): string {
  if (c.type === 'text' && typeof (c as { text?: unknown }).text === 'string') return (c as { text: string }).text;
  if (c.type === 'image') return '[image]';
  return JSON.stringify(c);
}

function toolResult(b: Extract<MpBlock, { type: 'tool_call' }>): ToolCallBlock['result'] {
  if (b.status === 'denied') {
    const message = b.deny_message || 'The call was denied.';
    return { content: [{ type: 'text', text: message }], is_error: true, error: { code: 'denied', message } };
  }
  if (b.status !== 'completed' && b.status !== 'error') return undefined;
  const content: ToolResultContent[] = (b.result ?? []).map((c) => ({ type: 'text', text: contentText(c) }));
  return { content, is_error: b.status === 'error' };
}

function toolStatus(s: Extract<MpBlock, { type: 'tool_call' }>['status']): ToolCallBlock['status'] {
  if (s === 'pending') return 'pending';
  if (s === 'running') return 'running';
  if (s === 'completed') return 'complete';
  return 'error';
}

function blocksOf(m: MpMessage, messageId: string): SessionLogBlock[] {
  const out: SessionLogBlock[] = [];
  m.blocks.forEach((b, i) => {
    const id = `${messageId}:${i}`;
    if (b.type === 'tool_call') {
      const call = b as Extract<MpBlock, { type: 'tool_call' }>;
      const result = toolResult(call);
      out.push({
        id,
        type: 'tool_call',
        call_id: call.id,
        name: call.name,
        kind: TOOL_KINDS[call.name] ?? 'other',
        input: call.input,
        status: toolStatus(call.status),
        ...(result ? { result } : {}),
      });
    } else if (b.type === 'reasoning') {
      out.push({ id, type: 'reasoning', text: (b as { text: string }).text });
    } else if (b.type === 'error') {
      // Shown in `error`, not as a block.
    } else {
      out.push({ id, type: 'text', text: contentText(b as MpContent) });
    }
  });
  return out;
}

function usageOf(u: MpMessage['usage']): Usage | null {
  if (!u) return null;
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cache_read: u.cache_read_input_tokens ?? 0,
    cache_write: u.cache_creation_input_tokens ?? 0,
  };
}

/** One Managed PI message as a Kortix session-log message. `ids` maps Managed PI message ids to the Kortix ids a prompt carried. */
export function toSessionLogMessage(m: MpMessage, threadId: string, ids?: ReadonlyMap<string, string>): SessionLogMessage {
  const messageId = ids?.get(m.id) ?? m.id;
  const errorText = m.blocks.filter((b) => b.type === 'error').map((b) => (b as { text: string }).text).join('\n');
  const toolCalls = m.blocks.some((b) => b.type === 'tool_call');
  const done = m.status !== 'streaming';
  const status: SessionLogMessage['status'] = m.status;
  const finish: SessionLogMessage['finish'] =
    m.role !== 'assistant' || !done
      ? null
      : m.status === 'interrupted'
        ? 'aborted'
        : m.status === 'error'
          ? 'error'
          : toolCalls
            ? 'tool_calls'
            : 'stop';
  return {
    ...SCHEMA,
    message_id: messageId,
    thread_id: threadId,
    seq: m.seq,
    role: m.role,
    kind: 'turn',
    status,
    in_context: true,
    origin: m.role === 'user' ? 'prompt' : undefined,
    model: m.role === 'assistant' && m.model ? { provider: 'kortix', model: m.model, api: 'openai-chat' } : null,
    usage: m.role === 'assistant' ? usageOf(m.usage) : null,
    finish,
    error: errorText ? { code: m.status === 'interrupted' ? 'interrupted' : 'model_error', message: errorText } : null,
    created_at: m.created_at,
    completed_at: done ? m.updated_at : null,
    producer: PRODUCER,
    blocks: blocksOf(m, messageId),
  };
}

/** The root thread: Managed PI sessions have one. */
export function rootThread(threadId: string, createdAt: string) {
  return {
    ...SCHEMA,
    thread_id: threadId,
    parent_thread_id: null,
    spawned_by: null,
    agent: null,
    title: null,
    created_at: createdAt,
  };
}

// ─── The live stream ────────────────────────────────────────────────────────

/** One v2 runtime frame, as kortixd writes it: `{ seq, type, at, payload, session }`. */
export interface RuntimeFrame {
  type: string;
  seq?: number;
  at: string;
  payload: unknown;
  session?: string;
}

/**
 * Turns Managed PI's message stream into v2 runtime frames for one session.
 *
 * - A message frame is a `log.message` put at its `rev` (frame seq = rev).
 * - Managed PI streams text as `agent.message_delta` before the response
 *   exists as a message. The first delta opens a live message
 *   (`live_<n>`, a streaming put with one empty text block) and each delta
 *   appends to it; when the real message arrives, the live one is removed
 *   (a tombstone) and the real one replaces it.
 * - An assistant message superseded by a newer one is complete unless a tool
 *   of it still waits (Managed PI closes it without a new revision).
 * - A live user message starts a turn (`log.status` busy). A live assistant
 *   message that ends (complete, error or interrupted) ends it: `log.status`
 *   idle and `kortix.turn` with its verdict.
 */
export class StreamTranslator {
  private liveSeq = 0;
  private live: { id: string; rev: number } | null = null;
  private lastRev: number;
  /** Assistant messages sent as streaming, by Managed PI id, with their last translated form. */
  private readonly open = new Map<string, MpMessage>();

  constructor(
    private readonly threadId: string,
    /** Revisions at or below it were history when the stream opened: they start and end no turn. */
    private readonly headRev: number,
    private readonly ids: ReadonlyMap<string, string> = new Map(),
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.lastRev = headRev;
  }

  hello(epoch: string, since: number | null): RuntimeFrame {
    return { type: 'kortix.hello', at: this.now(), payload: { epoch, head_seq: this.headRev, first_seq: 0, since } };
  }

  heartbeat(): RuntimeFrame {
    return { type: 'kortix.heartbeat', at: this.now(), payload: { head_seq: this.lastRev } };
  }

  /** A `log.status` frame for the session's current state (sent once after hello). */
  status(busy: boolean): RuntimeFrame {
    return { type: 'log.status', at: this.now(), payload: { thread_id: this.threadId, status: busy ? 'busy' : 'idle' }, session: this.threadId };
  }

  message(m: MpMessage): RuntimeFrame[] {
    const out: RuntimeFrame[] = [];
    const isLive = m.rev > this.headRev;
    if (m.rev > this.lastRev) this.lastRev = m.rev;
    if (m.role === 'assistant' && this.live) {
      out.push(this.put({ message_id: this.live.id, rev: this.live.rev + 1 }, m.rev));
      this.live = null;
    }
    // Earlier responses a newer message closed.
    for (const [id, prev] of this.open) {
      if (id === m.id || prev.seq >= m.seq) continue;
      this.open.delete(id);
      const waiting = prev.blocks.some((b) => b.type === 'tool_call' && ((b as { status: string }).status === 'pending' || (b as { status: string }).status === 'running'));
      if (!waiting) out.push(this.put({ rev: m.rev, message: toSessionLogMessage({ ...prev, status: 'complete', rev: m.rev }, this.threadId, this.ids) }, m.rev));
    }
    out.push(this.put({ rev: m.rev, message: toSessionLogMessage(m, this.threadId, this.ids) }, m.rev));
    if (m.role === 'assistant') {
      if (m.status === 'streaming') this.open.set(m.id, m);
      else this.open.delete(m.id);
    }
    if (isLive && m.role === 'user') out.push(this.status(true));
    if (isLive && m.role === 'assistant' && m.status !== 'streaming') {
      out.push(this.status(false));
      out.push({
        type: 'kortix.turn',
        seq: m.rev,
        at: this.now(),
        payload: { runtime_session_id: this.threadId, verdict: m.status === 'complete' ? 'completed' : m.status === 'interrupted' ? 'aborted' : 'failed', error: null },
        session: this.threadId,
      });
    }
    return out;
  }

  delta(text: string): RuntimeFrame[] {
    if (!text) return [];
    const out: RuntimeFrame[] = [];
    if (!this.live) {
      this.liveSeq += 1;
      this.live = { id: `live_${this.threadId}_${this.liveSeq}`, rev: this.lastRev };
      const at = this.now();
      out.push(
        this.put(
          {
            rev: this.live.rev,
            message: {
              ...SCHEMA,
              message_id: this.live.id,
              thread_id: this.threadId,
              seq: Number.MAX_SAFE_INTEGER,
              role: 'assistant',
              kind: 'turn',
              status: 'streaming',
              in_context: true,
              model: null,
              usage: null,
              finish: null,
              error: null,
              created_at: at,
              completed_at: null,
              producer: PRODUCER,
              blocks: [{ id: `${this.live.id}:0`, type: 'text', text: '' }],
            } satisfies SessionLogMessage,
          },
          this.lastRev,
        ),
      );
    }
    out.push({
      type: 'log.block.delta',
      at: this.now(),
      payload: { thread_id: this.threadId, message_id: this.live.id, block_id: `${this.live.id}:0`, delta: text },
      session: this.threadId,
    });
    return out;
  }

  private put(payload: unknown, seq: number): RuntimeFrame {
    return { type: 'log.message', seq, at: this.now(), payload, session: this.threadId };
  }
}

/** One frame as an SSE event, the way kortixd writes it. */
export function sseFrame(f: RuntimeFrame): string {
  const body = f.type === 'kortix.hello' || f.type === 'kortix.heartbeat' ? { type: f.type, at: f.at, ...(f.payload as object) } : f;
  return `event: ${f.type}\n${f.seq !== undefined ? `id: ${f.seq}\n` : ''}data: ${JSON.stringify(body)}\n\n`;
}

/** Parses an SSE byte stream into `{ event, data }` records. */
export function* parseSse(buffer: { text: string }): Generator<{ event: string | null; data: string }> {
  let i: number;
  while ((i = buffer.text.indexOf('\n\n')) >= 0) {
    const frame = buffer.text.slice(0, i);
    buffer.text = buffer.text.slice(i + 2);
    let event: string | null = null;
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data.push(line.slice(6));
    }
    if (data.length) yield { event, data: data.join('\n') };
  }
}
