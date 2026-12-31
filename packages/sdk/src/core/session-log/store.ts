/**
 * The client store of one session's log (`kortix.session/2`): a pure reducer over the
 * pages the API serves and the `log.*` frames of the runtime stream. Framework-free;
 * `browser/stores/sync-store.ts` keeps one state per session, and every function here
 * returns the SAME state object when nothing changed, so a store subscriber sees no change.
 *
 * Shape. Threads by `thread_id`, without their messages. Messages by thread, ascending
 * `seq` (the record's order; ids are opaque, so they never order anything). Blocks stay
 * in their message, in record order (the order the model saw them), and are addressed by
 * block id (F1). `revs` keeps the highest `rev` seen per message id, tombstones included.
 *
 * Merge rules (`events.ts` and `wire.ts` in api-contract):
 *  - `log.message` put `{ rev, message }`: applied when `rev` is above the one held.
 *  - `log.message` tombstone `{ message_id, rev }`: the message leaves; its rev stays, so
 *    an older put cannot revive it.
 *  - `log.block.delta`: text appended to a text or reasoning block, until the next put of
 *    that message replaces the whole record. A delta for a message or block the store does
 *    not hold is dropped, with no placeholder: kortixd (P4.3b) puts a streaming record before
 *    the first delta of a message.
 *  - `log.thread`: the thread head replaces the one held.
 *  - `log.state`: an older `generation` (a zombie box) is ignored; the session fields merge.
 *  - A page carries no revs: a page message never replaces a message the stream delivered,
 *    and never revives a tombstoned one. Two exceptions: a finished record replaces a held
 *    streaming one, and a prompt at a real seq replaces its held copy at a queued seq. Within
 *    its window a page drops a held message it
 *    lacks unless the stream revised it: that message was deleted, or came from an older saved
 *    copy. The window starts at the page's first `seq` (at the start without `has_more`) and
 *    ends at `before_seq` for an older page, at the end of the thread for the box's own page
 *    (`{ box: true }`), and at its own last `seq` for the API's newest page, which lags the
 *    box's: a message after that stays. An API page of a newer generation than the thread's
 *    last newest page (a restarted box) settles the whole tail. Only the box's page settles a
 *    queued prompt (the API never stores one). A page of an older generation than the thread's
 *    last newest page changes nothing (`isStaleSessionLogPage`). A page's streaming copy never
 *    replaces a finished record held.
 *  - A newest page that reaches no held message of its thread (every held one is below its first
 *    seq) leaves a hole nothing reads: the held messages leave with their revs, a queued prompt
 *    stays, and the thread offers its older pages again (KRTX-4973).
 *  - `older` keeps each thread's `has_more` from the oldest page read (`useSessionLogOlder`).
 *  - A streaming put (`status: 'streaming'`) is an ordinary put: the deltas that follow
 *    append to its blocks, and the final put (a higher `rev`) replaces it.
 *
 * `rev` only. The API orders revisions by `(generation, rev)`; a frame carries no
 * generation, and `rev` (`max(now µs, last + 1)`) already rises across boots.
 * `revs` keeps one number per message id the session ever had, tombstones included: it
 * grows with the session's own history and goes with `dropSessionLog`.
 * Every record is validated (`guard.ts`) before it is stored; an invalid one is dropped.
 */
import { isSessionLogMessage, isSessionLogThreadHead } from './guard';
import { normalizeShellExits } from './shell-exit';
import type { SessionLogPage } from './source';
import type { SessionLog, SessionLogMessage, SessionLogThread } from './types';

export type SessionLogThreadHead = Omit<SessionLogThread, 'messages'>;
export type SessionLogSessionRecord = Omit<SessionLog, 'threads'>;

export interface SessionLogState {
  generation: number;
  session: Partial<SessionLogSessionRecord>;
  threads: Record<string, SessionLogThreadHead>;
  messages: Record<string, SessionLogMessage[]>;
  revs: Record<string, number>;
  /** Per thread: the oldest page read said older messages exist (`has_more`). Absent before a page of the thread. */
  older: Record<string, boolean>;
  /** Per thread: the highest generation of a newest page (not an older one) applied to it. Absent before one (and on a state held before this field existed). */
  pageGenerations?: Record<string, number>;
}

/** The `log.*` frame as the store receives it: the runtime event shape, with the wire's own event id. */
export interface SessionLogEventInput {
  type: string;
  properties: unknown;
  id?: string;
}

export const EMPTY_SESSION_LOG_STATE: SessionLogState = Object.freeze({
  generation: 0,
  session: {},
  threads: {},
  messages: {},
  revs: {},
  older: {},
  pageGenerations: {},
});

/**
 * The lowest provisional seq of a queued prompt: the box serves the last of n queued prompts at
 * `Number.MAX_SAFE_INTEGER`, the one before it one lower (kortixd `pi/session-log.ts`, "the
 * queued seq"). No real seq comes near it.
 */
export const SESSION_LOG_QUEUED_SEQ_FLOOR = Number.MAX_SAFE_INTEGER - 1_000_000;

type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => typeof v === 'object' && v !== null && !Array.isArray(v);
const isRev = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** The thread that holds message `id`, if any. */
function threadOfMessage(state: SessionLogState, id: string): string | undefined {
  for (const [thread, list] of Object.entries(state.messages)) if (list.some((m) => m.message_id === id)) return thread;
  return undefined;
}

function without(state: SessionLogState, id: string): Record<string, SessionLogMessage[]> {
  const thread = threadOfMessage(state, id);
  if (thread === undefined) return state.messages;
  return { ...state.messages, [thread]: state.messages[thread]!.filter((m) => m.message_id !== id) };
}

/** The store holds `message`'s id as a finished record (any status but `streaming`). */
function heldFinished(state: SessionLogState, message: SessionLogMessage): boolean {
  return state.messages[message.thread_id]?.some((m) => m.message_id === message.message_id && m.status !== 'streaming') ?? false;
}

/** Equal JSON values: a page read again yields equal records, and the held ones stay. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}

/** Insert one live frame. Pages batch their writes in mergePageMessages. */
function put(messages: Record<string, SessionLogMessage[]>, received: SessionLogMessage): Record<string, SessionLogMessage[]> {
  const message = normalizeShellExits(received);
  const list = (messages[message.thread_id] ?? []).filter((m) => m.message_id !== message.message_id);
  let at = list.length;
  while (at > 0 && list[at - 1]!.seq > message.seq) at--;
  list.splice(at, 0, message);
  return { ...messages, [message.thread_id]: list };
}

function applyMessage(state: SessionLogState, p: unknown): SessionLogState {
  if (!isObj(p) || !isRev(p.rev)) return state;
  if ('message' in p) {
    if (!isSessionLogMessage(p.message)) return state;
    const id = p.message.message_id;
    if ((state.revs[id] ?? -1) >= p.rev) return state;
    // pi streams a message once, before its final record: a streaming put that reaches a finished
    // record is a late frame, not news (F-012: a page settled it after the final put was lost).
    if (p.message.status === 'streaming' && heldFinished(state, p.message)) return state;
    return { ...state, messages: put(without(state, id), p.message), revs: { ...state.revs, [id]: p.rev } };
  }
  if (typeof p.message_id !== 'string' || (state.revs[p.message_id] ?? -1) >= p.rev) return state;
  return { ...state, messages: without(state, p.message_id), revs: { ...state.revs, [p.message_id]: p.rev } };
}

// Consecutive text/reasoning edits of the last assistant message preserve
// grouping. An opaque key lets turn readers share work even if they skipped
// frames. No list points back to an older snapshot. A put or page creates a
// new list without a key, as does a delta anywhere else in the thread.
const tailStreams = new WeakMap<SessionLogMessage[], object>();
export const tailStreamOf = (messages: SessionLogMessage[]) => tailStreams.get(messages);

/** Resolve a run's text only after finding a live target. A missed target must
 * leave the wire ids available for replay once the message arrives. */
export function applyLogDelta(
  state: SessionLogState,
  p: unknown,
  readRun?: (thread: string, message: string, block: string) => string | undefined,
): SessionLogState {
  if (!isObj(p) || typeof p.delta !== 'string' || typeof p.thread_id !== 'string') return state;
  const list = state.messages[p.thread_id];
  if (!list) return state;
  // Deltas usually target the tail, sometimes just before queued prompts.
  let at = list.length - 1;
  while (at >= 0 && list[at]?.message_id !== p.message_id) at--;
  if (at < 0) return state;
  const message = list[at]!;
  const index = message.blocks.findIndex((b) => b.id === p.block_id);
  const block = message.blocks[index];
  if (!block || (block.type !== 'text' && block.type !== 'reasoning')) return state;
  // Deltas extend a streaming record only (kortixd puts one before the first delta). A finished
  // record (its final put, or a page) already holds its whole text: a delta sent before its end and
  // applied after it (runtime frames are coalesced, control frames are not) would add it twice (F-012).
  if (message.status !== 'streaming') return state;
  const text = readRun ? readRun(p.thread_id, message.message_id, block.id) : p.delta;
  if (text === undefined) return state;
  const blocks = message.blocks.slice();
  blocks[index] = { ...block, text: block.text + text };
  const next = list.slice();
  next[at] = { ...message, blocks };
  if (at === list.length - 1 && message.role === 'assistant' && message.kind === 'turn' && !message.error) {
    tailStreams.set(next, tailStreams.get(list) ?? {});
  }
  return { ...state, messages: { ...state.messages, [p.thread_id]: next } };
}

export function applySessionLogEvent(state: SessionLogState, event: SessionLogEventInput): SessionLogState {
  const p = event.properties;
  switch (event.type) {
    case 'log.message':
      return applyMessage(state, p);
    case 'log.block.delta':
      return applyLogDelta(state, p);
    case 'log.thread':
      return isSessionLogThreadHead(p) ? { ...state, threads: { ...state.threads, [p.thread_id]: p } } : state;
    case 'log.state':
      if (!isObj(p) || !isRev(p.generation) || p.generation < state.generation || !isObj(p.session)) return state;
      return { ...state, generation: p.generation, session: { ...state.session, ...p.session } };
    default:
      return state;
  }
}

/**
 * A page of an older generation than the thread's last newest page: a box that was replaced (a
 * zombie), or a stored log the new box has not journaled to yet. It holds nothing newer, and
 * {@link applySessionLogPage} ignores it, an older page (`before_seq`) too. A reader that got one
 * from the box counts it as a failed box read.
 */
export function isStaleSessionLogPage(state: SessionLogState, page: SessionLogPage): boolean {
  return page.thread_id !== null && page.generation < (state.pageGenerations?.[page.thread_id] ?? -Infinity);
}

/**
 * Index each touched thread once. Stream precedence uses the original snapshot,
 * while equality uses the settled window plus earlier writes in this page.
 * Map insertion order breaks seq ties exactly like successive live puts.
 */
function mergePageMessages(
  state: SessionLogState,
  messages: SessionLogState['messages'],
  incoming: SessionLogMessage[],
): SessionLogState['messages'] {
  const groups = new Map<string, SessionLogMessage[]>();
  for (const message of incoming) {
    if (!isSessionLogMessage(message)) continue;
    const group = groups.get(message.thread_id);
    if (group) group.push(message);
    else groups.set(message.thread_id, [message]);
  }

  let result = messages;
  for (const [thread, page] of groups) {
    const held = messages[thread] ?? [];
    const original = state.messages[thread] ?? held;
    // Bound the temporary index to the page even on a long-running thread.
    const ids = new Set(page.map((m) => m.message_id));
    const index = (list: SessionLogMessage[]) => {
      const byId = new Map<string, SessionLogMessage>();
      for (const m of list) if (ids.has(m.message_id)) byId.set(m.message_id, m);
      return byId;
    };
    const priorById = index(original);
    const settled = original === held ? priorById : index(held);
    const writes = new Map<string, SessionLogMessage>();
    for (const message of page) {
      const id = message.message_id;
      const prior = priorById.get(id);
      // A final record or a real queue position can repair a missed frame (F-012).
      const finishes = message.status !== 'streaming' && prior?.status === 'streaming';
      const placed = message.seq < SESSION_LOG_QUEUED_SEQ_FLOOR && prior && prior.seq >= SESSION_LOG_QUEUED_SEQ_FLOOR;
      if (state.revs[id] !== undefined && !finishes && !placed) continue;
      if (message.status === 'streaming' && prior && prior.status !== 'streaming') continue;

      const normalized = normalizeShellExits(message);
      if (sameValue(writes.get(id) ?? settled.get(id), normalized)) continue;
      // A repeated id moves behind other writes at the same seq.
      writes.delete(id);
      writes.set(id, normalized);
    }
    if (!writes.size) continue;
    if (result === messages) result = { ...messages };
    const batch = [...writes.values()];
    const start = held[0]?.seq ?? Number.POSITIVE_INFINITY;
    if (!settled.size && batch.every((m) => m.seq < start)) {
      // The usual history load: prepend the entire page in one copy.
      result[thread] = batch.sort((a, b) => a.seq - b.seq).concat(held);
    } else {
      const kept = held.filter((m) => !writes.has(m.message_id));
      result[thread] = kept.concat(batch).sort((a, b) => a.seq - b.seq);
    }
  }
  return result;
}

/**
 * `beforeSeq`: the page answers `before_seq` (an older page); it then settles only below it.
 * Without it the page is the newest one of its thread.
 * `options.box`: the page is the box's own (`source: 'box'`: the API relayed `GET /kortix/runtime/log`), which answers for the
 * thread's tail; without it the page is the API's stored log, which lags the box.
 */
export function applySessionLogPage(state: SessionLogState, page: SessionLogPage, beforeSeq?: number, options?: { box?: boolean }): SessionLogState {
  if (isStaleSessionLogPage(state, page)) return state;
  const thread = page.thread_id;
  const pageGenerations = state.pageGenerations ?? {};
  let messages = state.messages;
  let older = state.older;
  let revs = state.revs;
  let held = thread === null ? undefined : messages[thread];
  if (thread !== null) {
    // The page answers for the thread's older messages when it reaches back as far as the
    // held ones: an older page, the first page of the thread, or a page holding all of it.
    // The newest page read again after older pages (a reconnect) does not undo their answer.
    const first = page.messages[0]?.seq;
    const oldest = beforeSeq !== undefined || !held?.length || !page.has_more || (first !== undefined && first <= held[0]!.seq);
    if (oldest && state.older[thread] !== page.has_more) older = { ...older, [thread]: page.has_more };
  }
  // A newest page that reaches no held message (every held one is below its first seq): what lies
  // between them is unknown. A re-open applies the device's saved copy, the page of the last open,
  // then the newest page; a tab that missed more than a page reads the newest page after it. Kept,
  // the held messages and the page left a hole that nothing reads: older pages are read only below
  // the first held message, so the replies in the hole stayed missing until a hard refresh
  // (KRTX-4973). The held messages leave, with their revs, so the older pages the thread offers
  // again put them back in order. A queued prompt's seq is no position: it stays.
  if (thread !== null && held?.length && beforeSeq === undefined && page.has_more) {
    const real = (m: SessionLogMessage) => m.seq < SESSION_LOG_QUEUED_SEQ_FLOOR;
    const first = page.messages.reduce((min, m) => (real(m) ? Math.min(min, m.seq) : min), Infinity);
    if (first !== Infinity && !held.some((m) => real(m) && m.seq >= first)) {
      const gone = held.filter(real);
      if (gone.length) {
        held = held.filter((m) => !real(m));
        messages = { ...messages, [thread]: held };
        revs = { ...revs };
        for (const m of gone) delete revs[m.message_id];
        older = { ...older, [thread]: true };
      }
    }
  }
  // The page is the thread's truth from its first seq (from the start without `has_more`) up to
  // `beforeSeq` (an older page), or to the end (the box's own page): a held message there that
  // it lacks and that the stream never revised was deleted, or came from an older copy (the
  // device's saved copy). It leaves. The API's newest page answers only up to its own last seq:
  // it lags the box's by the journal's post interval (minutes when posts fail), so a message
  // after its last seq is newer than the page and stays, a reply still streaming there too (a
  // deletion there comes as a tombstone, or with the box's next page). A queued prompt's
  // provisional seq is no position in the log: only the box's page settles it (the API never
  // stores one). An API page of a newer
  // generation (a box restarted from the stored log) settles the whole tail: a reply the old
  // box never journaled is gone with it. The generation compared is the thread's last newest
  // page's, not the state's: the new box's `log.state` frame often arrives before its page.
  if (thread !== null && held) {
    const from = page.has_more ? (page.messages[0]?.seq ?? Infinity) : -Infinity;
    const last =
      beforeSeq !== undefined || options?.box || page.generation > (pageGenerations[thread] ?? page.generation)
        ? Infinity
        : page.messages.reduce((max, m) => (m.seq < SESSION_LOG_QUEUED_SEQ_FLOOR ? Math.max(max, m.seq) : max), -Infinity);
    const to = beforeSeq ?? Infinity;
    const kept = new Set(page.messages.map((m) => m.message_id));
    // The API never stores a queued prompt: only the box's page answers for one.
    const queued = (m: SessionLogMessage) => m.seq >= SESSION_LOG_QUEUED_SEQ_FLOOR;
    const vouched = (m: SessionLogMessage) => m.seq >= from && m.seq < to && (queued(m) ? !!options?.box : m.seq <= last);
    const settled = held.filter((m) => !vouched(m) || kept.has(m.message_id) || revs[m.message_id] !== undefined);
    if (settled.length !== held.length) messages = { ...messages, [thread]: settled };
  }
  messages = mergePageMessages(state, messages, page.messages);
  let threads = state.threads;
  for (const head of page.threads) {
    if (!isSessionLogThreadHead(head) || sameValue(threads[head.thread_id], head)) continue;
    if (threads === state.threads) threads = { ...state.threads };
    threads[head.thread_id] = head;
  }
  // A page is a snapshot: only a newer generation overrides the session fields the stream
  // delivered; at the same or an older one, it fills only the fields the state lacks.
  const newer = page.generation > state.generation;
  const merged = newer ? { ...state.session, ...page.session } : { ...page.session, ...state.session };
  const session = sameValue(merged, state.session) ? state.session : merged;
  const generation = Math.max(page.generation, state.generation);
  // Only the newest page answers for the tail; an older page (`beforeSeq`) does not move it.
  const nextGenerations =
    thread === null || beforeSeq !== undefined || (pageGenerations[thread] ?? -1) >= page.generation
      ? pageGenerations
      : { ...pageGenerations, [thread]: page.generation };
  // Nothing changed: the same state, so every selector keeps its result.
  if (
    generation === state.generation &&
    session === state.session &&
    threads === state.threads &&
    messages === state.messages &&
    revs === state.revs &&
    older === state.older &&
    nextGenerations === pageGenerations
  ) return state;
  return {
    ...state,
    generation,
    session,
    threads,
    messages,
    revs,
    older,
    pageGenerations: nextGenerations === pageGenerations ? state.pageGenerations ?? pageGenerations : nextGenerations,
  };
}

/**
 * Forget a thread's messages below `seq`, with their revs, and offer its older pages again: an
 * older page (`before_seq`) puts them back in order. A queued prompt's seq is no position: it
 * stays. A tombstone keeps its rev. The same state when nothing leaves.
 */
export function dropSessionLogBefore(state: SessionLogState, thread: string, seq: number): SessionLogState {
  const held = state.messages[thread];
  if (!held?.length || held[0]!.seq >= seq) return state;
  const revs = { ...state.revs };
  const kept: SessionLogMessage[] = [];
  for (const m of held) {
    if (m.seq >= seq) kept.push(m);
    else delete revs[m.message_id];
  }
  return { ...state, messages: { ...state.messages, [thread]: kept }, revs, older: { ...state.older, [thread]: true } };
}

/** How far a trim looks back for the prompt that starts the turn it would cut. */
const TRIM_TURN_REACH = 200;

/**
 * Keep a thread's newest `keep` messages, and the rest of the turn the cut falls in. A session
 * left open for days, or read far back, otherwise holds every message it ever showed. For a
 * reader at the end of the thread: the messages above leave the screen's list too.
 */
export function trimSessionLogThread(state: SessionLogState, thread: string, keep: number): SessionLogState {
  const held = state.messages[thread];
  if (!held) return state;
  let end = held.length;
  while (end > 0 && held[end - 1]!.seq >= SESSION_LOG_QUEUED_SEQ_FLOOR) end--;
  let at = end - keep;
  if (at <= 0) return state;
  for (let back = at; back >= 0 && at - back <= TRIM_TURN_REACH; back--) {
    if (held[back]!.role !== 'user') continue;
    at = back;
    break;
  }
  return dropSessionLogBefore(state, thread, held[at]!.seq);
}

const logs = new WeakMap<SessionLogState, SessionLog | null>();
/** The thread built from a head and its message list: a frame that touches neither keeps the thread object. */
const joined = new WeakMap<SessionLogThreadHead, { messages: SessionLogMessage[] | undefined; thread: SessionLogThread }>();

function threadOf(head: SessionLogThreadHead, messages: SessionLogMessage[] | undefined): SessionLogThread {
  const cached = joined.get(head);
  if (cached && cached.messages === messages) return cached.thread;
  const thread = { ...head, messages: messages ?? [] };
  joined.set(head, { messages, thread });
  return thread;
}

/**
 * The whole record: threads in arrival order, each with its messages. Null before the session record is known.
 * A thread keeps its identity while its head and its message list are unchanged, so a delta to one
 * thread re-renders no consumer of another.
 */
export function selectSessionLog(state: SessionLogState): SessionLog | null {
  const cached = logs.get(state);
  if (cached !== undefined) return cached;
  const session = state.session.session_id === undefined ? null : (state.session as SessionLogSessionRecord);
  const log = session && {
    ...session,
    threads: Object.values(state.threads).map((head) => threadOf(head, state.messages[head.thread_id])),
  };
  logs.set(state, log);
  return log;
}

/** One thread with its messages; the root thread when `threadId` is omitted. */
export function selectSessionLogThread(state: SessionLogState, threadId?: string | null): SessionLogThread | null {
  const threads = selectSessionLog(state)?.threads ?? [];
  return threads.find((t) => (threadId ? t.thread_id === threadId : t.parent_thread_id === null)) ?? null;
}
