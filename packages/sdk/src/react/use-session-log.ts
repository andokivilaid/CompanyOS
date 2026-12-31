'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { retainSessionLog, startSessionLogSync } from '../core/session-log/sync-controller';
import { getSessionCacheOwnership, resolveSessionCacheOwnerScope, sessionCacheOwnerScopesConflict } from '../browser/session-sync/session-cache-ownership';
import { onTabVisible } from '../browser/session-sync/visibility';
import { useSyncStore } from '../browser/stores/sync-store';
import { openSessionStream, type SessionControlStreamOptions } from '../core/session/control-stream';
import { sessionLogOfV1Rows, sessionLogThreadWithV1Rows } from '../core/session-log/v1-view';
import { sessionLogThreadWithPrompts } from '../core/session-log/prompts-view';
import type { SessionPrompt, SessionSentPrompt } from '../core/rest/projects-client/sessions';
import {
  fetchSessionLogPage,
  loadSessionLogPage,
  SESSION_LOG_FIRST_PAGE_LIMIT,
  SESSION_LOG_OLDER_PAGE_LIMIT,
  type LoadSessionLogPage,
  type ScheduleSessionLogRead,
  type SessionLogDialect,
  type SessionLogSyncState,
} from '../core/session-log/source';
import { currentSavedCopyStore } from '../core/session-sync/saved-copy-store';
import { isStaleSessionLogPage, selectSessionLog, selectSessionLogThread } from '../core/session-log/store';
import type { SessionLog, SessionLogThread } from '../core/session-log/types';
import { usePacedStoreValue, useSessionMessages, type SessionMessagesOptions, type SessionMessagesSource } from './use-session-messages';

/** The unpaced selector's answer while `throttleMs` paces the thread. */
const PACED = Symbol('paced');

const sourced = new WeakMap<SessionLog, SessionLog & { source: 'v1' | 'v2' }>();
const withSource = (log: SessionLog, source: 'v1' | 'v2') => {
  let out = sourced.get(log);
  if (!out) sourced.set(log, (out = { ...log, source }));
  return out;
};

/**
 * The session log of runtime session `threadId ?? root` while the session reads v1: the
 * `fromV1` view (`sessionLogOfV1Rows`) of the rows `useSessionMessages` renders. Null
 * without a runtime session id, and while the store holds no row for it. `enabled: false`
 * (a v2 log exists) reads no rows, so a v1 row change does not re-render the caller.
 */
function useV1SessionLog(session: SessionMessagesSource, threadId: string | null | undefined, enabled: boolean, options?: SessionMessagesOptions): SessionLog | null {
  const native = enabled ? threadId || session.runtimeSessionId || session.opencodeSessionId || null : null;
  const rows = useSessionMessages(
    enabled ? { ...session, runtimeSessionId: native, opencodeSessionId: null } : { projectId: '', sessionId: '', runtimeSessionId: null, opencodeSessionId: null },
    { throttleMs: enabled ? options?.throttleMs : 0 },
  );
  return useMemo(() => (native && rows.length ? sessionLogOfV1Rows(session.sessionId, native, rows) : null), [session.sessionId, native, rows]);
}

/**
 * The session log (`kortix.session/2`) of a session a `useSession` hook owns: every thread,
 * its messages by `seq`, and their blocks. `source` names where it came from:
 *  - `'v2'`: the API's session log, once the API serves the session's log. The v1 hooks (`useSessionMessages`,
 *    `useSession().messages`) read the same records through `toV1`.
 *  - `'v1'`: before that, the `fromV1` conversion of the v1 rows `useSessionMessages` renders
 *    for `runtimeSessionId`: one root thread whose id is the runtime session id. The turn that
 *    runs stays open (`fromV1` with `live: true`). Null without a `runtimeSessionId`, and
 *    while the store holds no row for it.
 *
 * Read-only: it starts no request. The record keeps its identity until the session log (v2)
 * or the rows (v1) change, and a v1 message keeps its identity while its row is unchanged.
 */
export function useSessionLog(session: SessionMessagesSource): (SessionLog & { source: 'v1' | 'v2' }) | null {
  const v2 = useSyncStore((state) => {
    const log = state.sessionLogs[session.sessionId];
    return log ? selectSessionLog(log) : null;
  });
  const v1 = useV1SessionLog(session, undefined, !v2);
  return v2 ? withSource(v2, 'v2') : v1 ? withSource(v1, 'v1') : null;
}

/**
 * The session record of a session's v2 log, without its threads: `restore_grade`,
 * `grade_counts`, `harness`, `ext` and the other session fields, as the API's page and the
 * stream's `log.state` frames built them (a field not sent yet is absent). Null while the session
 * reads v1. The record keeps its identity through message puts and block deltas, so a consumer
 * re-renders only when a page or a session patch changes it: read session fields here, not
 * through {@link useSessionLog}, which changes with every message.
 */
export function useSessionLogRecord(session: Pick<SessionMessagesSource, 'sessionId'>): Partial<Omit<SessionLog, 'threads'>> | null {
  return useSyncStore((state) => state.sessionLogs[session.sessionId]?.session ?? null);
}

/** The thread pages in flight, one per session and thread, however many rows show the thread. */
const threadReads = new Set<string>();
/** When a thread's read last failed (the journal had not posted it yet): it is retried after {@link THREAD_RETRY_MS}. */
const threadFailedAt = new Map<string, number>();
const THREAD_RETRY_MS = 5_000;

/** Reads a sub-agent thread's first page. Internal; tests replace it (`undefined` restores the default) and start clean. */
let threadLoader: LoadSessionLogPage | null = loadSessionLogPage;
export function setSessionLogThreadLoader(loader: LoadSessionLogPage | null | undefined): void {
  threadLoader = loader === undefined ? loadSessionLogPage : loader;
  threadFailedAt.clear();
}

function readThread(projectId: string, sessionId: string, threadId: string): void {
  const key = `${sessionId}\u0000${threadId}`;
  if (!threadLoader || threadReads.has(key) || Date.now() - (threadFailedAt.get(key) ?? -Infinity) < THREAD_RETRY_MS) return;
  threadReads.add(key);
  void fetchSessionLogPage(threadLoader, projectId, sessionId, { thread: threadId, limit: SESSION_LOG_FIRST_PAGE_LIMIT, live: true })
    .then((page) => {
      if (page?.thread_id !== threadId) return void threadFailedAt.set(key, Date.now());
      threadFailedAt.delete(key);
      // The log may have gone (the session left v2) while the page was read.
      if (useSyncStore.getState().sessionLogs[sessionId]) useSyncStore.getState().applySessionLogPage(sessionId, page);
    })
    .finally(() => threadReads.delete(key));
}

/**
 * One thread of {@link useSessionLog}, with its messages: the root thread when `threadId` is
 * omitted, a sub-agent's thread by its id. On v1 a thread id is a runtime session id, and the
 * thread is the `fromV1` view of that runtime session's rows. On v2 the v1 store rows the log
 * does not hold yet join the thread's messages as `fromV1` messages, placed by time (an older
 * page before them, an optimistic send after them), until the log's put of the same id replaces them. `null` when the thread is unknown (v2), or
 * the store holds no row of that runtime session (v1). `options.throttleMs` paces the thread on
 * both paths as {@link useSessionMessages} paces the v1 rows: a transcript reads a streaming turn
 * at most once per window (leading and trailing edge; the last change always lands).
 * On v2 a sub-agent thread the log names but has not read yet loads its newest page
 * (`GET …/log?thread=&live=1`: the box's page while the box answers, applied as a stored page, which
 * settles only up to its own last seq), once per session and thread; the root thread is `useSession`'s. A
 * failed read (the journal has not posted the thread yet) retries when the thread's next
 * message arrives, at most every 5 s.
 */
export interface SessionLogThreadOptions extends SessionMessagesOptions {
  /**
   * The session's inbox (`useSessionPrompts`): its `prompts` and `sent`. The prompts the
   * thread does not hold join it as provisional user messages under their own `message_id`
   * (`sessionLogThreadWithPrompts`), and the log's put of that id replaces them. A booting
   * session with no log yet shows its first prompt. Root thread only.
   */
  prompts?: { prompts: readonly SessionPrompt[]; sent: readonly SessionSentPrompt[] };
}

export function useSessionLogThread(
  session: SessionMessagesSource,
  threadId?: string | null,
  options?: SessionLogThreadOptions,
): SessionLogThread | null {
  const throttleMs = options?.throttleMs && options.throttleMs > 0 ? options.throttleMs : 0;
  const select = (state: ReturnType<typeof useSyncStore.getState>) => {
    const log = state.sessionLogs[session.sessionId];
    if (!log) return undefined;
    const thread = selectSessionLogThread(log, threadId);
    // Without local rows, selectSessionRows would convert the entire log to v1
    // just for the merge to discard every converted row as already held.
    if (!thread || !state.messages[thread.thread_id]?.length) return thread;
    const id = thread.thread_id;
    const owner = resolveSessionCacheOwnerScope('none', `${session.projectId}/${session.sessionId}`);
    if (sessionCacheOwnerScopesConflict(getSessionCacheOwnership(id), owner)) return thread;
    // The v1 rows the log lacks (an optimistic send) show until the log's put replaces them.
    return sessionLogThreadWithV1Rows(
      log,
      thread,
      state.buildSessionMessages(id, state.messages[id], state.parts),
      (messageId) => state.optimisticEchoOf(id, messageId),
      (fragmentId) => state.isFragment(id, fragmentId),
    );
  };
  // Unpaced: a plain store subscription. Paced: the selector is constant, and the paced
  // value delivers the thread on its own schedule, as `useSessionMessages` paces the v1 rows.
  const live = useSyncStore((state) => (throttleMs ? PACED : select(state)));
  const paced = usePacedStoreValue(select, `${session.sessionId}/${threadId ?? ''}`, throttleMs);
  const v2 = live === PACED ? paced : live;
  const v1 = useV1SessionLog(session, threadId, v2 === undefined, options);
  // -1: nothing to read. Else the thread's message count: a failed read retries when it grows.
  const unread = useSyncStore((state) => {
    const log = threadId ? state.sessionLogs[session.sessionId] : undefined;
    const head = threadId ? log?.threads[threadId] : undefined;
    return head && head.parent_thread_id !== null && log!.older[threadId!] === undefined ? (log!.messages[threadId!]?.length ?? 0) : -1;
  });
  const { projectId, sessionId } = session;
  useEffect(() => {
    if (unread >= 0 && projectId && threadId) readThread(projectId, sessionId, threadId);
  }, [unread, projectId, sessionId, threadId]);
  const thread = v2 !== undefined ? v2 : (v1?.threads[0] ?? null);
  const inbox = threadId ? undefined : options?.prompts;
  // The server can re-mint a prompt's id at delivery. The inbox row and `sent` name both ids,
  // and the sync store keeps the pairing, so the log's message under the new id replaces the
  // optimistic one sent under the old id, after the row leaves the inbox too.
  const runtimeThreadId = thread?.thread_id ?? null;
  useEffect(() => {
    if (!inbox || !runtimeThreadId) return;
    const store = useSyncStore.getState();
    for (const p of [...inbox.prompts, ...inbox.sent]) {
      const wire = p.wire_message_id;
      if (wire && p.message_id && wire !== p.message_id) store.registerOptimisticEcho(runtimeThreadId, wire, p.message_id);
    }
  }, [inbox?.prompts, inbox?.sent, runtimeThreadId]);
  const revs = useSyncStore((state) => (inbox ? state.sessionLogs[session.sessionId]?.revs : undefined));
  return useMemo(
    () => (inbox ? sessionLogThreadWithPrompts(session.sessionId, thread, inbox.prompts, inbox.sent, revs) : thread),
    [inbox?.prompts, inbox?.sent, revs, thread, session.sessionId],
  );
}

/**
 * Older messages of one thread of a v2 session, from `GET …/log?thread=&before_seq=`: the
 * root thread when `threadId` is omitted. `hasOlder` is the oldest page's `has_more`;
 * `loadOlder` reads the page before the thread's first `seq` (one request at a time, the
 * same promise to every caller). A failed read stops offering older messages, so a loop
 * that drains the history (print) ends; `olderFailed` then says why, and calling `loadOlder`
 * again retries the same page. Nothing on v1: the session has no log.
 * `trim(keep)` forgets all but the thread's newest `keep` messages, which `loadOlder` reads
 * again: a phone calls it once the reader is back at the end of a long thread.
 */
export function useSessionLogOlder(
  session: Pick<SessionMessagesSource, 'projectId' | 'sessionId'>,
  threadId?: string | null,
  options: { enabled?: boolean; loader?: LoadSessionLogPage | null } = {},
): { hasOlder: boolean; olderFailed: boolean; isLoadingOlder: boolean; loadOlder: () => Promise<void>; trim: (keep: number) => void } {
  const loader = options.loader === undefined ? loadSessionLogPage : options.loader;
  const enabled = (options.enabled ?? true) && !!loader;
  const { projectId, sessionId } = session;
  const thread = useSyncStore((state) => {
    const log = state.sessionLogs[sessionId];
    if (!log) return null;
    return threadId ?? Object.values(log.threads).find((head) => head.parent_thread_id === null)?.thread_id ?? null;
  });
  const more = useSyncStore((state) => (thread ? state.sessionLogs[sessionId]?.older[thread] === true : false));
  const key = `${projectId}/${sessionId}/${thread ?? ''}`;
  const [failedKey, setFailedKey] = useState<string | null>(null);
  useEffect(() => onTabVisible(() => setFailedKey(null)), []);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const inFlight = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const loadOlder = useCallback((): Promise<void> => {
    if (!enabled || !loader || !thread || !projectId) return Promise.resolve();
    if (inFlight.current?.key === key) return inFlight.current.promise;
    const state = useSyncStore.getState().sessionLogs[sessionId];
    const first = state?.messages[thread]?.[0]?.seq;
    if (state?.older[thread] !== true || first === undefined) return Promise.resolve();
    setLoadingKey(key);
    const promise = fetchSessionLogPage(loader, projectId, sessionId, { thread, before_seq: first, limit: SESSION_LOG_OLDER_PAGE_LIMIT })
      .then((page) => {
        const held = useSyncStore.getState().sessionLogs[sessionId];
        // A page of an older generation than the log's is a failed read: the cursor would not move.
        if (page?.thread_id === thread && held && !isStaleSessionLogPage(held, page)) {
          useSyncStore.getState().applySessionLogPage(sessionId, page, first);
          setFailedKey((current) => current === key ? null : current);
        } else setFailedKey(key);
      })
      .finally(() => {
        if (inFlight.current?.promise === promise) inFlight.current = null;
        setLoadingKey((current) => (current === key ? null : current));
      });
    inFlight.current = { key, promise };
    return promise;
  }, [enabled, loader, thread, projectId, sessionId, key]);
  const trim = useCallback(
    (keep: number) => {
      // An older page on its way answers for the messages just above the first one held.
      if (enabled && thread && !inFlight.current) useSyncStore.getState().trimSessionLogThread(sessionId, thread, keep);
    },
    [enabled, thread, sessionId],
  );
  const offered = enabled && more;
  return { hasOlder: offered && failedKey !== key, olderFailed: offered && failedKey === key, isLoadingOlder: loadingKey === key, loadOlder, trim };
}

/**
 * Internal (`useSession` mounts it). Negotiates the session's dialect from the API's answer
 * alone: no project flag, no runtime. `'v2'` from the first render, while the first page is
 * read. On v2:
 *  1. the device's saved v2 copy paints first;
 *  2. the newest page of the root thread replaces it and is saved (the v1 copy goes);
 *  3. while `/start` says the box is ready (`boxReady`), a live read of the same page follows
 *     (`GET …/log?live=1`). The API answers the running
 *     box's page (`source: 'box'`), which is ahead of its stored log: it holds the reply the box
 *     streams and a prompt waiting behind it. When the box is not running or does not answer
 *     within the API's budget, the API answers its stored log (`source: 'store'`). The client
 *     never reads the box's log itself;
 *  4. the session stream switches to `schema=v2` (`log.*` frames in place of the `message.*`
 *     ones) at the same runtime cursor; the page is read live again after each reconnect, on a
 *     `kortix.resync` (a v2 log on another epoch replays nothing for the old cursor), when the
 *     tab becomes visible again, and at each turn end.
 * A box page answers for the thread's tail; a stored page answers only up to its own last seq
 * (`applySessionLogPage`), so a stored page that lags the box removes no newer reply. Only a
 * stored page is saved on the device: a box page can hold a queued prompt at a provisional seq,
 * which no stored page settles.
 * Both kinds of thread read v2: a `fromV1` one (converted v1 records) and a native one (pi). Hosts render
 * the blocks (`sessionLogTurns`); the v1 hooks read a native thread through `toV1`.
 * Any answer without a page answers `'missing'`, and the stream stays without `schema=v2`;
 * `useSession` reads no v1 saved copy (`GET …/transcript`, P8.3). Two kinds:
 *  - a 404 coded `session_log_missing` (a new session whose journal has not posted yet): the
 *    session has no log, so a copy the device kept is dropped;
 *  - a failed read (a 5xx, the network, a 404 without that code, an invalid page): the copy on
 *    screen stays, and the page is read again after 2 s, 10 s and 30 s, or after the API's
 *    `Retry-After` (503 `session_log_converting`), at most 60 s.
 * Both are read again at the next turn end and after a stream reconnect, one request at a time.
 * While the box is ready (`boxReady`), each of those reads is followed by a live read: a new
 * session the API holds no log for yet reads the box's page and switches to v2 at once.
 * A session with no log is also read 6 s after each turn starts (pi journals mid-turn every
 * 5 s): a new session's first prompt can run before this tab's runtime connection, which is
 * live-only, so the user message frame was never seen.
 * Unmounting drops the log and cancels a pending retry. The newest finished messages stay in
 * memory and paint first when the session opens again (KRTX-6064).
 */
export function useSessionLogSync(
  projectId: string,
  sessionId: string,
  options: {
    enabled: boolean;
    loader?: LoadSessionLogPage | null;
    /** `/start` says the session's box is ready. Its flip to true reads the page live at once. */
    boxReady?: boolean;
    /** Filled with a live re-read of the newest page while the log is read. */
    reloadRef?: { current: (() => void) | null };
    /** Test seam: joins the session stream. */
    joinStream?: (options: SessionControlStreamOptions) => { close: () => void };
    /** Test seam: runs a timed retry after `ms`; returns its cancel. */
    schedule?: (run: () => void, ms: number) => () => void;
    /** Test seam: runs each read's deadline; a real timer by default. */
    readSchedule?: ScheduleSessionLogRead;
    /** Each first-page read's outcome: a page, no log yet (`missing`), or a failed read. */
    onRead?: (outcome: 'page' | 'missing' | 'failed') => void;
    /** A new value reads the log again from the start (a host's "Try again"). */
    revision?: number;
  },
): SessionLogSyncState {
  const loader = options.loader === undefined ? loadSessionLogPage : options.loader;
  const joinStream = options.joinStream ?? openSessionStream;
  const schedule = options.schedule ?? scheduleRetry;
  const readSchedule = options.readSchedule;
  const active = options.enabled && !!loader && !!projectId && !!sessionId;
  const onRead = useRef(options.onRead);
  useEffect(() => {
    onRead.current = options.onRead;
  });
  const revision = options.revision ?? 0;
  const key = `${projectId}/${sessionId}`;
  const negotiated: SessionLogDialect = active ? 'v2' : 'v1';
  // The last read answered no page: the session has no log to show yet.
  const [missingKey, setMissingKey] = useState<string | null>(null);
  const state: SessionLogSyncState = negotiated !== 'v2' ? 'v1' : missingKey === key ? 'missing' : 'v2';
  // Whether the box is ready as of this render; the effect reads it when a read finds no page.
  const boxReady = !!options.boxReady;
  const boxReadyRef = useRef(boxReady);
  boxReadyRef.current = boxReady;
  // The running effect's read for a box that got ready after its first read.
  const readLiveRef = useRef<(() => void) | null>(null);
  const reloadRef = options.reloadRef;

  useEffect(() => {
    if (negotiated !== 'v2' || !loader) return;
    const sync = startSessionLogSync({
      projectId, sessionId, loader, store: useSyncStore.getState,
      copies: currentSavedCopyStore(), joinStream, schedule, readSchedule, onTabVisible,
      boxReady: () => boxReadyRef.current,
      onRead: (outcome) => onRead.current?.(outcome),
      setMissing: (missing) => setMissingKey(missing ? key : null),
      reloadRef,
    });
    readLiveRef.current = sync.readLive;
    return () => {
      readLiveRef.current = null;
      sync.dispose();
    };
    // `revision` is read only as a dependency: a new value re-runs the whole read.
  }, [negotiated, loader, joinStream, schedule, readSchedule, projectId, sessionId, revision]);

  // The box got ready after mount: the first read could not read it live.
  const hadBoxReady = useRef(boxReady);
  useEffect(() => {
    if (boxReady && !hadBoxReady.current) readLiveRef.current?.();
    hadBoxReady.current = boxReady;
  }, [boxReady]);

  return state;
}

/**
 * Keeps a session's log while this component is mounted, also while no reader of it runs: a host
 * that keeps a session view mounted but hidden (its effects, so its reads, stopped) holds it from
 * outside that view, so the view shown again still has every page it had read (KRTX-5860).
 */
export function useRetainSessionLog(sessionId: string): void {
  useEffect(() => retainSessionLog(useSyncStore.getState, sessionId), [sessionId]);
}

function scheduleRetry(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}
