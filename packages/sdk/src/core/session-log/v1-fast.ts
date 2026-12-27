/**
 * Read-only, zero-`structuredClone` v2 -> v1 projection for `v1-view.ts`, `v1-parts.ts`, and
 * `tool-call.ts`, with per-block WeakMap caching so a streaming text delta converts only the
 * changed block and preserves `Part` object identity for every unchanged block.
 *
 * Keeps the exact projection rules of `./v1.ts` (which stays byte-identical to
 * `packages/api-contract/src/session-log/v1.ts` for `v1.test.ts`). Internal; never exported
 * from the package barrel.
 */
import type { KortixMessageInfo, KortixPart } from '../runtime/transcript-types';
import { KORTIX_TRANSCRIPT_SCHEMA, isTurnErrorCode, type TurnErrorCode } from '../runtime/transcript-types';
import type {
  CompactionBlock,
  Ext,
  SessionLogBlock,
  SessionLogMessage,
  ToolCallBlock,
  ToolResultContent,
} from './types';
import type { V1Change, V1Row } from './v1';

type J = Record<string, any>;
type MessageData = { info?: V1Change; summary?: V1Change; parts?: unknown; runtime_session_id?: string | null };
type Ctx = { sessionID: string | null; messageID: string; created: number | undefined; fromV1: boolean };

const IMPORT = 'kortix-v1-import';
const FINISH_V1 = new Map<unknown, string>([
  ['stop', 'stop'],
  ['tool_calls', 'tool-calls'],
  ['length', 'length'],
  ['error', 'error'],
]);
const CLASS_V1: Partial<Record<TurnErrorCode, string>> = {
  aborted: 'MessageAbortedError',
  content_filter: 'ContentFilterError',
};

const isObj = (v: unknown): v is J => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const own = (o: J, k: string) => (Object.hasOwn(o, k) ? o[k] : undefined);
const createdOf = (r: V1Row) => num(isObj(r.info) && isObj(r.info.time) ? r.info.time.created : undefined) ?? -Infinity;
const idOf = (r: V1Row) => String(isObj(r.info) ? r.info.id : '');
const rowOrder = (a: V1Row, b: V1Row) =>
  createdOf(a) - createdOf(b) || (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0);
const define = (o: J, k: string, v: unknown) =>
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
const msOf = (s: string | null | undefined) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

function apply(built: unknown, change: V1Change | undefined): unknown {
  if (!change) return built;
  if ('set' in change) return change.set;
  if ('del' in change) return undefined;
  const out: J = isObj(built) ? { ...built } : {};
  for (const [k, c] of Object.entries(change.sub)) {
    const v = apply(own(out, k), c);
    if (v === undefined) delete out[k];
    else define(out, k, v);
  }
  return out;
}

const v1Ext = (ext: Ext | undefined) =>
  ext ? Object.values(ext).find((e) => e.version === KORTIX_TRANSCRIPT_SCHEMA) : undefined;

const urlOf = (a: { url?: string; ref?: string }, c: Ctx) =>
  a.url !== undefined ? { url: a.url } : a.ref !== undefined && !c.fromV1 ? { url: a.ref } : {};

const textOf = (content: ToolResultContent[] | undefined) => {
  if (!content || content.length === 0) return '';
  let out = '';
  for (let i = 0; i < content.length; i++) {
    const item = content[i]!;
    if (item.type === 'text') out += item.text;
  }
  return out;
};

const head = (b: { id: string }, c: Ctx) => ({
  id: b.id,
  ...(c.sessionID !== null && { sessionID: c.sessionID }),
  messageID: c.messageID,
});

const detailsOf = (b: ToolCallBlock): J => {
  if (isObj(b.result?.details)) return b.result.details;
  const ownExt = b.ext
    ? Object.values(b.ext).find((e) => e.version !== KORTIX_TRANSCRIPT_SCHEMA && isObj((e.data as J | undefined)?.details))
    : undefined;
  return ownExt ? (ownExt.data as J).details : {};
};

function toolState(b: ToolCallBlock, c: Ctx, base: J): J {
  const r = b.result;
  const input = b.input === null || b.input === undefined ? {} : { input: b.input };
  const start = msOf(b.started_at) ?? c.created;
  const end = msOf(b.ended_at) ?? start;
  const meta = r?.exit_code !== undefined ? { exit: r.exit_code } : {};
  if (b.status === 'pending') return { status: 'pending', input: b.input ?? {}, raw: '' };
  if (b.status === 'running') {
    return { status: 'running', input: b.input ?? {}, ...(b.title && { title: b.title }), time: { start } };
  }
  if (b.status === 'error') {
    return {
      status: 'error',
      ...input,
      error: textOf(r?.content),
      ...(r?.exit_code !== undefined && { metadata: meta }),
      time: { start, end },
    };
  }
  const atts: J[] = [];
  const content = r?.content;
  if (content) {
    for (let i = 0; i < content.length; i++) {
      const x = content[i]!;
      if (x.type === 'attachment') {
        atts.push({ ...base, id: `${b.id}-a${i}`, type: 'file', mime: x.mime, ...urlOf(x, c) });
      }
    }
  }
  const compacted = msOf(r?.cleared_at);
  return {
    status: 'completed',
    ...input,
    output: textOf(r?.content),
    title: b.title ?? '',
    metadata: { ...detailsOf(b), ...meta },
    time: { start, end, ...(compacted !== undefined && { compacted }) },
    ...(atts.length && { attachments: atts }),
  };
}

function partOf(b: SessionLogBlock, c: Ctx): unknown {
  const base = head(b, c);
  switch (b.type) {
    case 'text':
      return { ...base, type: 'text', text: b.text, ...(b.synthetic !== undefined && { synthetic: b.synthetic }) };
    case 'reasoning':
      return { ...base, type: 'reasoning', text: b.text, time: { start: c.created } };
    case 'attachment':
      return { ...base, type: 'file', mime: b.mime, ...(b.name !== undefined && { filename: b.name }), ...urlOf(b, c) };
    case 'tool_call':
      return {
        ...base,
        type: 'tool',
        callID: b.call_id,
        tool: b.name,
        state: toolState(b, c, { ...(c.sessionID !== null && { sessionID: c.sessionID }), messageID: c.messageID }),
      };
    case 'step':
      return b.phase === 'start'
        ? { ...base, type: 'step-start' }
        : {
            ...base,
            type: 'step-finish',
            reason: 'stop',
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          };
    case 'compaction':
      return {
        ...base,
        type: 'compaction',
        auto: b.trigger === 'auto' || b.trigger === 'overflow',
        ...(b.trigger === 'overflow' && { overflow: true }),
        ...(b.first_kept_message_id !== null && { tail_start_id: b.first_kept_message_id }),
        ...(b.mode === 'record' && { mode: 'record' as const }),
        ...(b.tokens_before !== undefined && { tokens_before: b.tokens_before }),
        ...(b.entries !== undefined && { entries: b.entries }),
      };
    case 'harness':
      if (b.kind === 'nested_part') {
        return isObj(b.data) && isObj(b.data.part) && b.data.part.type === 'tool' ? { ...b.data.part, ...base } : undefined;
      }
      if (c.fromV1 && (b.harness === 'opencode' || b.harness === 'pi')) return b.data;
      return b.model_visible && b.fallback_text !== undefined
        ? { ...base, type: 'text', text: b.fallback_text, synthetic: true }
        : undefined;
    case 'subtask':
      return undefined;
  }
}

function errorV1(e: { code: string; message: string }): J {
  if (!isTurnErrorCode(e.code)) return { name: e.code, data: { message: e.message } };
  return { name: CLASS_V1[e.code] ?? 'UnknownError', code: e.code, data: { message: e.message } };
}

function assistantInfo(m: SessionLogMessage, c: Ctx, over: J = {}): J {
  const u = m.usage;
  const finish = m.finish === null ? undefined : FINISH_V1.get(m.finish);
  return {
    id: m.message_id,
    ...(c.sessionID !== null && { sessionID: c.sessionID }),
    role: 'assistant',
    time: { created: c.created, ...(m.completed_at !== null && { completed: msOf(m.completed_at) }) },
    ...(m.reply_to && { parentID: m.reply_to }),
    modelID: m.model?.model ?? '',
    providerID: m.model?.provider ?? '',
    ...(m.model?.variant !== undefined && { variant: m.model.variant }),
    mode: m.agent ?? '',
    agent: m.agent ?? '',
    path: { cwd: '', root: '' },
    cost: u?.cost ?? 0,
    tokens: {
      input: u?.input ?? 0,
      output: u?.output ?? 0,
      reasoning: u?.reasoning ?? 0,
      cache: { read: u?.cache_read ?? 0, write: u?.cache_write ?? 0 },
    },
    ...(finish && { finish }),
    ...(m.error && { error: errorV1(m.error) }),
    ...over,
  };
}

function infoOf(m: SessionLogMessage, c: Ctx): J {
  if (m.role === 'assistant') return assistantInfo(m, c);
  return {
    id: m.message_id,
    ...(c.sessionID !== null && { sessionID: c.sessionID }),
    role: 'user',
    time: { created: c.created },
    agent: m.agent ?? '',
    model: {
      providerID: m.model?.provider ?? '',
      modelID: m.model?.model ?? '',
      ...(m.model?.variant !== undefined && { variant: m.model.variant }),
    },
  };
}

function summaryOf(m: SessionLogMessage, cb: CompactionBlock, c: Ctx): { info: J; parts: J[] } {
  const id = `${m.message_id}-summary`;
  const info = assistantInfo(
    { ...m, reply_to: m.message_id, agent: 'compaction', finish: m.status === 'complete' ? 'stop' : null },
    c,
    { id, summary: true },
  );
  return {
    info,
    parts: [
      {
        id: `${id}-p0`,
        ...(c.sessionID !== null && { sessionID: c.sessionID }),
        messageID: id,
        type: 'text',
        text: cb.summary,
      },
    ],
  };
}

/**
 * 2-slot WeakMap cache per `SessionLogBlock` so `v1-view.ts` (real head) and `v1-parts.ts`
 * (synthetic head when `native_id !== thread_id` or `v1Thread` differs) never evict each other,
 * and a streaming text delta reuses the exact `Part` object for every unchanged block in O(1).
 */
type BlockPartEntry = {
  k1: string;
  v1: unknown;
  k2?: string;
  v2?: unknown;
};
const blockParts = new WeakMap<SessionLogBlock, BlockPartEntry>();

function projectedBlockPart(b: SessionLogBlock, c: Ctx, ctxKey: string): unknown {
  const cached = blockParts.get(b);
  if (cached) {
    if (cached.k1 === ctxKey) return cached.v1;
    if (cached.k2 === ctxKey) return cached.v2;
  }
  const raw = partOf(b, c);
  const built = raw === undefined ? undefined : apply(raw, v1Ext((b as { ext?: Ext }).ext)?.data as V1Change | undefined);
  if (cached) {
    cached.k2 = ctxKey;
    cached.v2 = built;
  } else {
    blockParts.set(b, { k1: ctxKey, v1: built });
  }
  return built;
}

const STANDALONE_CTX: Ctx = { sessionID: null, messageID: '', created: undefined, fromV1: true };
const STANDALONE_KEY = '\0||u|1';

/** Fast no-clone single-block projection matching `tool-call.ts`'s `blockPartOf`. */
export function blockPartOfFast(block: SessionLogBlock): unknown {
  return projectedBlockPart(block, STANDALONE_CTX, STANDALONE_KEY);
}

/** Fast no-clone message projection matching `v1.ts`'s `rowsOf` without `structuredClone`. */
export function rowsOfFast(m: SessionLogMessage, threadNative: string | null, v1Thread: boolean): V1Row[] {
  const v1 = v1Thread || m.producer.harness === IMPORT;
  if (!v1 && (m.role === 'system' || m.kind === 'context')) return [];
  const d = v1Ext(m.ext)?.data as MessageData | undefined;
  const sessionID = d && 'runtime_session_id' in d ? (d.runtime_session_id ?? null) : threadNative;
  const created = msOf(m.created_at);
  const c: Ctx = { sessionID, messageID: m.message_id, created, fromV1: v1 };
  let parts: unknown;
  if (d && 'parts' in d) {
    parts = d.parts;
  } else {
    const ctxKey = `${sessionID ?? '\0'}|${m.message_id}|${created ?? 'u'}|${v1 ? 1 : 0}`;
    const out: unknown[] = [];
    for (let i = 0; i < m.blocks.length; i++) {
      const p = projectedBlockPart(m.blocks[i]!, c, ctxKey);
      if (p !== undefined) out.push(p);
    }
    parts = out;
  }
  const rows = [{ runtime_session_id: sessionID, info: apply(infoOf(m, c), d?.info), parts } as V1Row];
  if (m.kind === 'compaction') {
    const cb = m.blocks.find((b): b is CompactionBlock => b.type === 'compaction');
    if (cb && cb.summary !== null) {
      const s = apply(summaryOf(m, cb, c), d?.summary) as { info: KortixMessageInfo; parts: KortixPart[] };
      rows.push({ runtime_session_id: sessionID, info: s.info, parts: s.parts });
      if (rowOrder(rows[0]!, rows[1]!) > 0) {
        const tmp = rows[0]!;
        rows[0] = rows[1]!;
        rows[1] = tmp;
      }
    }
  }
  return rows;
}
