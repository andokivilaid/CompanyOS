import type { SessionControlStreamOptions } from '../session/control-stream';
import type { SavedCopyStore } from '../session-sync/saved-copy-store';
import { readSessionLog, SESSION_LOG_FIRST_PAGE_LIMIT, SESSION_LOG_OLDER_PAGE_LIMIT, type LoadSessionLogPage, type ScheduleSessionLogRead, type SessionLogRead, type SessionLogPage } from './source';
import { isStaleSessionLogPage, SESSION_LOG_QUEUED_SEQ_FLOOR, type SessionLogState, type SessionLogEventInput } from './store';

interface LogSyncStore {
  sessionLogs: Record<string, SessionLogState>;
  applySessionLogPage(sessionId: string, page: SessionLogPage, beforeSeq?: number, options?: { box?: boolean }): void;
  applySessionLogEvent(sessionId: string, event: SessionLogEventInput): void;
  dropSessionLogBefore(sessionId: string, threadId: string, seq: number): void;
  dropSessionLog(sessionId: string): void;
}

type SessionLogOwnership = { count: number; coveredThrough: Map<string, number>; firstSeen: Map<string, number>; pageRevision: number; appliedPageRevision: number };

// Readers share a store entry; only its last reader may discard the transcript.
const readers = new WeakMap<() => LogSyncStore, Map<string, SessionLogOwnership>>();

// Hot in-memory LRU cache of stored pages, and of each log as its reader left
// it, scoped to the active SavedCopyStore instance (automatically drops on
// sign-out / user change). Lets switching back to a recently visited session
// paint synchronously on frame 0 without waiting for async IndexedDB reads,
// while still allowing `dropSessionLog` on unmount.
const MAX_HOT_STORED_PAGES = 16;
const hotStoredPages = new WeakMap<SavedCopyStore, Map<string, SessionLogPage>>();

function readHotStoredPage(copies: SavedCopyStore | null, scope: string): SessionLogPage | null {
  if (!copies) return null;
  const cache = hotStoredPages.get(copies);
  const hit = cache?.get(scope) ?? null;
  if (hit && cache) {
    // Refresh LRU order.
    cache.delete(scope);
    cache.set(scope, hit);
  }
  return hit;
}

function writeHotStoredPage(copies: SavedCopyStore | null, scope: string, page: SessionLogPage): void {
  if (!copies || page.messages.length === 0) return;
  let cache = hotStoredPages.get(copies);
  if (!cache) {
    cache = new Map();
    hotStoredPages.set(copies, cache);
  }
  cache.delete(scope);
  cache.set(scope, page);
  while (cache.size > MAX_HOT_STORED_PAGES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
    else break;
  }
}

/**
 * The root thread as its reader leaves it, as a newest page. A stored page lags a running turn, so a
 * session reopened mid-turn painted the live reply without its prompt until the next page landed
 * (KRTX-6064). Finished records only: the stream puts a streaming reply again when it joins, and a
 * queued prompt holds no real seq. Null before a page: the held messages may miss their start.
 */
function heldPage(state: SessionLogState | undefined): SessionLogPage | null {
  const root = Object.values(state?.threads ?? {}).find((thread) => thread.parent_thread_id === null)?.thread_id;
  if (!state || !root || state.older[root] === undefined) return null;
  const held = (state.messages[root] ?? []).filter((m) => m.status !== 'streaming' && m.seq < SESSION_LOG_QUEUED_SEQ_FLOOR);
  const messages = held.slice(-SESSION_LOG_FIRST_PAGE_LIMIT);
  return {
    session: state.session,
    generation: state.pageGenerations?.[root] ?? state.generation,
    threads: Object.values(state.threads),
    thread_id: root,
    messages,
    has_more: state.older[root] || messages.length < held.length,
  };
}

function dropHotStoredPage(copies: SavedCopyStore | null, scope: string): void {
  if (!copies) return;
  hotStoredPages.get(copies)?.delete(scope);
}

const DELTA_COALESCE_WINDOW_MS = 16;

/** The most older pages one re-read fetches to close a gap: past it, the pages the reader asks for do. */
const MAX_BRIDGE_PAGES = 20;

function claimSessionLog(store: () => LogSyncStore, sessionId: string): SessionLogOwnership {
  let owners = readers.get(store);
  if (!owners) {
    owners = new Map();
    readers.set(store, owners);
  }
  let ownership = owners.get(sessionId);
  if (!ownership) {
    ownership = { count: 0, coveredThrough: new Map(), firstSeen: new Map(), pageRevision: 0, appliedPageRevision: 0 };
    owners.set(sessionId, ownership);
  }
  ownership.count += 1;
  return ownership;
}

function releaseSessionLog(store: () => LogSyncStore, sessionId: string, ownership: SessionLogOwnership): void {
  ownership.count -= 1;
  if (ownership.count > 0) return;
  readers.get(store)?.delete(sessionId);
  store().dropSessionLog(sessionId);
}

/**
 * Keeps a session's log, with every page read so far, while none of its readers runs: a
 * session view kept hidden stops its reads and stream, and shown again finds the transcript
 * where the reader left it (KRTX-5860). The returned release drops the log when nothing else
 * holds it.
 */
export function retainSessionLog(store: () => LogSyncStore, sessionId: string): () => void {
  const ownership = claimSessionLog(store, sessionId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSessionLog(store, sessionId, ownership);
  };
}

/** Owns one session log's reads and stream until its host disposes it. */
export function startSessionLogSync({ projectId, sessionId, loader, store, copies, joinStream, schedule, readSchedule, onTabVisible, boxReady, onRead, setMissing, reloadRef }: {
  projectId: string; sessionId: string; loader: LoadSessionLogPage;
  store: () => LogSyncStore; copies: SavedCopyStore | null;
  joinStream: (options: SessionControlStreamOptions) => { close: () => void };
  schedule: (run: () => void, ms: number) => () => void;
  /** Runs each read's deadline (`SESSION_LOG_READ_DEADLINE_MS`); a real timer by default. */
  readSchedule?: ScheduleSessionLogRead;
  onTabVisible: (run: () => void) => () => void;
  boxReady: () => boolean;
  onRead: (outcome: 'page' | 'missing' | 'failed') => void;
  setMissing: (missing: boolean) => void;
  reloadRef?: { current: (() => void) | null };
}) {
    const ownership = claimSessionLog(store, sessionId);
    const controller = new AbortController();
    let stream: { close: () => void } | null = null;
    let stopped = false;
    let busy = false;
    // The last turn end the session stream reported, kept across re-joins: a different one is a turn end.
    let lastEnded: string | null | undefined;
    // The running turns a mid-turn read was scheduled for, kept across re-joins: one read per turn.
    const midTurn = new Set<string>();
    // The page answered: the stream is on `schema=v2`.
    let onV2 = false;
    // Failed reads since the last answer, and the pending timed retry.
    let failures = 0;
    // Reads that answered "no log yet", for the backoff of the next one.
    let missingReads = 0;
    let cancelRetry: (() => void) | null = null;
    const join = (options: Omit<SessionControlStreamOptions, 'projectId' | 'sessionId'>) => {
      stream?.close();
      stream = joinStream({ projectId, sessionId, ...options });
    };
    // Only stored pages establish durable coverage; stream puts and box tails may be ahead.
    const coveredThrough = ownership.coveredThrough;
    // Order successful pages by request start, stored and live alike. A newer failed request
    // cannot invalidate a useful answer. Stream record revisions and tombstones are reconciled
    // by the reducer, not this ordering.
    const load = async (live: boolean): Promise<SessionLogRead> => {
      if (stopped) return { answer: null, retryAfterMs: null };
      const revision = ++ownership.pageRevision;
      const query = live ? { limit: SESSION_LOG_FIRST_PAGE_LIMIT, live: true } : { limit: SESSION_LOG_FIRST_PAGE_LIMIT };
      // Each read has a deadline: one that never answers would hold every later re-read.
      const read = await readSessionLog(loader, projectId, sessionId, query, controller.signal, readSchedule);
      if (stopped) return { answer: null, retryAfterMs: null };
      const { answer } = read;
      const held = store().sessionLogs[sessionId];
      // A page of an older generation than the log's holds nothing newer: not applied, not saved.
      if (answer && answer !== 'missing' && revision > ownership.appliedPageRevision && !(held && isStaleSessionLogPage(held, answer))) {
        // Only the box's page answers for the tail. A page with no `source` (an API from before
        // `live`) is the stored log.
        const box = answer.source === 'box';
        // The reducer may discard a disjoint box window. Keep its recovery boundary
        // until the journal can bridge it, without claiming durable coverage.
        if (answer.thread_id) {
          const first = held?.messages[answer.thread_id]?.[0]?.seq ?? answer.messages[0]?.seq;
          if (first !== undefined && !ownership.firstSeen.has(answer.thread_id)) ownership.firstSeen.set(answer.thread_id, first);
        }
        const bridge: { page: SessionLogPage; before: number }[] = [];
        // Bridge disjoint windows before the old cache can hide the missed interval from
        // pagination (which starts before its oldest record). Sequence numbers need not be contiguous.
        const previousLast = answer.thread_id
          ? coveredThrough.get(answer.thread_id) ?? ownership.firstSeen.get(answer.thread_id)
          : undefined;
        let oldest = answer.messages[0]?.seq;
        let more = answer.has_more;
        while (!box && !stopped && answer.thread_id && previousLast !== undefined && oldest !== undefined && oldest > previousLast && more && bridge.length < MAX_BRIDGE_PAGES) {
          const before = oldest;
          const older = await readSessionLog(loader, projectId, sessionId, {
            thread: answer.thread_id, before_seq: before, limit: SESSION_LOG_OLDER_PAGE_LIMIT,
          }, controller.signal, readSchedule);
          if (stopped || revision < ownership.appliedPageRevision) return { answer: null, retryAfterMs: null };
          const page = older.answer;
          if (!page || page === 'missing' || page.thread_id !== answer.thread_id || page.generation !== answer.generation) return { answer: null, retryAfterMs: older.retryAfterMs };
          const current = store().sessionLogs[sessionId];
          if (!current || isStaleSessionLogPage(current, page)) return { answer: null, retryAfterMs: null };
          oldest = page.messages[0]?.seq;
          more = page.has_more;
          if (oldest === undefined || oldest >= before) return { answer: null, retryAfterMs: null };
          bridge.push({ page, before });
        }
        ownership.appliedPageRevision = revision;
        store().applySessionLogPage(sessionId, answer, undefined, box ? { box } : undefined);
        for (const entry of bridge) store().applySessionLogPage(sessionId, entry.page, entry.before);
        // The gap is longer than the pages read: what lies below them is unknown. The older messages
        // leave, and "load older" reads down from the oldest page here, so no hole stays unread.
        if (bridge.length === MAX_BRIDGE_PAGES && more && answer.thread_id && previousLast !== undefined && oldest !== undefined && oldest > previousLast) {
          store().dropSessionLogBefore(sessionId, answer.thread_id, oldest);
        }
        if (!box && answer.thread_id && answer.messages.length) {
          coveredThrough.set(answer.thread_id, answer.messages.at(-1)!.seq);
        }
        if (!box) {
          writeHotStoredPage(copies, `${projectId}/${sessionId}`, answer);
          void copies?.write(projectId, sessionId, answer);
        }
      }
      return read;
    };
    // The live read. One on the wire at a time: a reconnect, a resync, a tab-visible signal and
    // a turn end can fire together, and they would all read the same page.
    let liveRead: Promise<SessionLogRead> | null = null;
    let invalidated = false;
    let cancelCoverageRetry: (() => void) | null = null;
    let coverageRetries = 0;
    const reload = (fresh = false): Promise<SessionLogRead> => {
      if (fresh) {
        cancelCoverageRetry?.();
        cancelCoverageRetry = null;
        coverageRetries = 0;
      }
      if (liveRead && fresh) invalidated = true;
      if (!liveRead) {
        liveRead = (async () => {
          let read: SessionLogRead;
          do {
            invalidated = false;
            read = await load(true);
            // A failed box read falls back to the stored log. An invalidation during
            // either read still needs a snapshot taken after that signal.
            if (read.answer === null && !stopped) read = await load(false);
            else if (read.answer && read.answer !== 'missing' && read.answer.source === 'box' && read.answer.thread_id && !stopped) {
              const boundary = coveredThrough.get(read.answer.thread_id);
              const first = read.answer.messages[0]?.seq;
              // A disjoint box tail is not a durable coverage boundary. Reconcile the
              // journal independently, and retain its boundary while it catches up.
              if (first !== undefined && (boundary === undefined || first > boundary)) {
                await load(false);
                const covered = coveredThrough.get(read.answer.thread_id);
                if (!stopped && (covered === undefined || first > covered) && !cancelCoverageRetry && coverageRetries < SESSION_LOG_RETRY_DELAYS_MS.length) {
                  cancelCoverageRetry = schedule(() => {
                    cancelCoverageRetry = null;
                    void reload();
                  }, SESSION_LOG_RETRY_DELAYS_MS[coverageRetries++]!);
                }
              }
            }
          } while (invalidated && !stopped);
          return read;
        })().finally(() => {
          liveRead = null;
        });
      }
      return liveRead;
    };
    // The re-read a turn end asks for. A live read already on the wire started before the turn
    // ended and answers a snapshot without the finished reply: read again once it settles.
    let cancelSettlement: (() => void) | null = null;
    let settlement = 0;
    // Turn-end can precede the durable journal commit. Bound follow-ups even when
    // a valid page is incomplete: the page has no turn-token commit watermark.
    const followSettlement = () => {
      cancelSettlement?.();
      const token = ++settlement;
      let retry = 0;
      const next = () => {
        if (stopped || token !== settlement || retry === SESSION_LOG_RETRY_DELAYS_MS.length) return;
        cancelSettlement = schedule(() => {
          cancelSettlement = null;
          if (stopped || token !== settlement) return;
          void (onV2 ? reload() : attempt()).finally(next);
        }, SESSION_LOG_RETRY_DELAYS_MS[retry++] ?? SESSION_LOG_RETRY_MAX_MS);
      };
      next();
    };
    const reloadAfterTurnEnd = () => {
      followSettlement();
      void reload(true);
    };
    // A `kortix.control.turn` frame that reports a turn end this effect has not seen. The first
    // frame of a connection names the last end at join, which is not news.
    const endedTurn = (frame: { type: string; payload?: unknown }): boolean => {
      if (frame.type !== 'kortix.control.turn') return false;
      const payload = frame.payload as { last_ended?: { turn_token?: string } | null } | null;
      const ended = payload?.last_ended?.turn_token ?? null;
      const seen = lastEnded;
      lastEnded = ended;
      if (seen === undefined && ended) followSettlement();
      return seen !== undefined && ended !== seen;
    };
    // Re-read after a reconnect (`up` after a drop); the first report is the connection already up.
    const onReconnect = (run: () => void) => {
      let connected = true;
      return (up: boolean) => {
        if (up && !connected) run();
        connected = up;
      };
    };
    // Leading+trailing 16ms coalescer for `log.block.delta` frames arriving on
    // the session-log stream: first token lands immediately (0ms TTFT), rapid
    // follow-up tokens within 16ms batch into one store write per block key.
    type DeltaFrame = SessionLogEventInput & {
      type: 'log.block.delta';
      properties: { thread_id: string; message_id: string; block_id: string; delta: string };
    };
    const pendingDeltas = new Map<string, DeltaFrame[]>();
    let cancelDeltaFlush: (() => void) | null = null;
    const flushDeltas = () => {
      cancelDeltaFlush?.();
      cancelDeltaFlush = null;
      if (pendingDeltas.size === 0 || stopped) {
        pendingDeltas.clear();
        return;
      }
      const batches = Array.from(pendingDeltas.values());
      pendingDeltas.clear();
      const s = store();
      for (const frames of batches) {
        const first = frames[0]!;
        if (frames.length === 1) {
          s.applySessionLogEvent(sessionId, first);
        } else {
          const mergedDelta = frames.map((f) => f.properties.delta).join('');
          s.applySessionLogEvent(sessionId, {
            ...first,
            properties: { ...first.properties, delta: mergedDelta },
            coalesced: frames,
          } as SessionLogEventInput);
        }
      }
    };
    const handleRuntimeLogEvent = (event: SessionLogEventInput) => {
      if (!event.type.startsWith('log.')) return;
      if (event.type === 'log.block.delta') {
        const p = event.properties as { thread_id?: string; message_id?: string; block_id?: string; delta?: string } | undefined;
        if (p?.thread_id && p?.message_id && p?.block_id && typeof p.delta === 'string') {
          if (!cancelDeltaFlush) {
            // Leading edge: deliver immediately and arm the 16ms coalescing window.
            store().applySessionLogEvent(sessionId, event);
            cancelDeltaFlush = schedule(flushDeltas, DELTA_COALESCE_WINDOW_MS);
            return;
          }
          const key = `${p.thread_id}:${p.message_id}:${p.block_id}`;
          const list = pendingDeltas.get(key);
          if (list) list.push(event as DeltaFrame);
          else pendingDeltas.set(key, [event as DeltaFrame]);
          return;
        }
      }
      // Preserve ordering: flush any buffered deltas before non-delta log frames.
      if (pendingDeltas.size > 0) flushDeltas();
      store().applySessionLogEvent(sessionId, event);
    };
    const goV2 = () => {
      failures = 0;
      missingReads = 0;
      cancelRetry?.();
      cancelRetry = null;
      setMissing(false);
      // A v2 connection resumes at the v1 cursor; a server on another epoch answers
      // `kortix.resync` and replays nothing, so the page is read again then, as after a reconnect.
      // `runtime: true`: the `log.*` frames ride the runtime channel. A full session already has a
      // runtime subscriber; a view (`useSessionView`) has none, and its thread froze at the first page.
      join({
        schema: 'v2',
        runtime: true,
        // The join snapshot can precede the full runtime consumer after reload.
        // The log owns these frames from its first subscription. Store puts and
        // wire deltas are idempotent when another runtime consumer also sees them.
        onRuntimeEvent: handleRuntimeLogEvent,
        // A missed final record converges through the page at turn end (F-012).
        onControl: (frame) => {
          if (endedTurn(frame)) reloadAfterTurnEnd();
        },
        onConnectionChange: onReconnect(() => void reload(true)),
        onRuntimeResync: () => void reload(true),
      });
    };
    // The box got ready after the first read: read the page live now. A live read already on the
    // wire may have asked while the box was not ready: read again once it settles.
    const readLive = () => {
      if (stopped) return;
      if (!onV2) return void attempt();
      void reload(true);
    };
    const attempt = async (): Promise<void> => {
      if (busy || stopped) return;
      cancelRetry?.();
      cancelRetry = null;
      busy = true;
      const { answer, retryAfterMs } = await load(false);
      const page = answer === 'missing' ? null : answer;
      if (stopped) return;
      if (page) {
        // The stored page already establishes v2. Start receiving the join snapshot
        // now; the live read must not delay a streaming answer.
        onV2 = true;
        onRead?.('page');
        goV2();
        if (boxReady()) await reload();
        busy = false;
        return;
      }
      // No stored page: a ready box holds the log of a new session before its journal posts.
      const live = boxReady() ? (await reload()).answer : null;
      busy = false;
      if (stopped) return;
      onV2 = !!live && live !== 'missing';
      onRead?.(onV2 ? 'page' : answer === 'missing' ? 'missing' : 'failed');
      if (onV2) {
        goV2();
        return;
      }
      setMissing(true);
      if (answer === 'missing') {
        // The API holds no log for this session: a copy kept on the device is not its history.
        failures = 0;
        dropHotStoredPage(copies, `${projectId}/${sessionId}`);
        store().dropSessionLog(sessionId);
        // A new session's journal posts within seconds of its first turn. A view
        // (`useSessionView`) joins without the full control state and never sees that turn
        // end, so the page is also read again on a backoff until the log exists.
        const ms = SESSION_LOG_MISSING_DELAYS_MS[Math.min(missingReads, SESSION_LOG_MISSING_DELAYS_MS.length - 1)]!;
        missingReads += 1;
        cancelRetry = schedule(() => void attempt(), ms);
      } else if (failures < SESSION_LOG_RETRY_DELAYS_MS.length) {
        // A failed read is not "no log": the copy on screen stays, and the page is read again.
        const ms = Math.min(retryAfterMs ?? SESSION_LOG_RETRY_DELAYS_MS[failures]!, SESSION_LOG_RETRY_MAX_MS);
        failures += 1;
        cancelRetry = schedule(() => void attempt(), ms);
      }
      // No page is also read again at the next turn end and after a stream reconnect, on the
      // session stream without `schema=v2`.
      join({
        onControl: (frame) => {
          if (frame.type !== 'kortix.control.turn') return;
          if (endedTurn(frame)) return void attempt();
          const payload = frame.payload as { turns?: { turn_token?: string }[] } | null;
          // A running turn (also one the state at join holds): its user message frame may have
          // passed before this tab's runtime connection, which is live-only. pi journals while a
          // turn runs, so the page holds that message after the next mid-turn post.
          for (const turn of payload?.turns ?? []) {
            const token = turn?.turn_token;
            if (!token || midTurn.has(token)) continue;
            midTurn.add(token);
            if (!cancelRetry) cancelRetry = schedule(() => void attempt(), SESSION_LOG_MID_TURN_READ_MS);
          }
        },
        onConnectionChange: onReconnect(() => void attempt()),
      });
    };
    const scope = `${projectId}/${sessionId}`;
    const hot = readHotStoredPage(copies, scope);
    if (hot) {
      if (!store().sessionLogs[sessionId]) store().applySessionLogPage(sessionId, hot);
      void attempt();
    } else {
      const readResult = copies?.read(projectId, sessionId) ?? null;
      if (readResult && typeof (readResult as Promise<unknown>).then === 'function') {
        void (async () => {
          const saved = await (readResult as Promise<SessionLogPage | null>).catch(() => null);
          if (stopped) return;
          if (saved) {
            writeHotStoredPage(copies, scope, saved);
            if (!store().sessionLogs[sessionId]) store().applySessionLogPage(sessionId, saved);
          }
          await attempt();
        })();
      } else {
        const saved = readResult as SessionLogPage | null;
        if (saved) {
          writeHotStoredPage(copies, scope, saved);
          if (!store().sessionLogs[sessionId]) store().applySessionLogPage(sessionId, saved);
        }
        void attempt();
      }
    }
    // A tab that comes back is the least sure it has every frame (a background tab can lose
    // its stream silently): read the newest page again, as the v1 transcript reads its tail.
    // Foreground is also an explicit retry after initial network failures exhaust.
    const stopVisible = onTabVisible(() => {
      void (onV2 ? reload(true) : attempt());
    });
    if (reloadRef) reloadRef.current = () => void (onV2 ? reload(true) : attempt());
    const dispose = () => {
      if (stopped) return;
      if (reloadRef) reloadRef.current = null;
      stopVisible();
      stopped = true;
      cancelRetry?.();
      cancelDeltaFlush?.();
      cancelDeltaFlush = null;
      pendingDeltas.clear();
      cancelSettlement?.();
      cancelCoverageRetry?.();
      controller.abort();
      stream?.close();
      const left = heldPage(store().sessionLogs[sessionId]);
      if (left) writeHotStoredPage(copies, scope, left);
      releaseSessionLog(store, sessionId, ownership);
    };
    return { readLive, dispose };
}

/** The waits before the timed re-reads of a page that failed: three tries in about 42 s. */
const SESSION_LOG_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];
/** The waits before reading a session with no log yet again: then every 30 s until it has one. */
const SESSION_LOG_MISSING_DELAYS_MS = [3_000, 5_000, 10_000, 15_000, 30_000];
/** A running turn's read on a session with no log yet: after pi's mid-turn journal post (5 s). */
const SESSION_LOG_MID_TURN_READ_MS = 6_000;
/** The longest wait a `Retry-After` can set. */
const SESSION_LOG_RETRY_MAX_MS = 60_000;
