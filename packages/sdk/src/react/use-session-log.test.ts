import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Activity, createElement, useState, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { LoadSessionLogPage, SessionLogPage, SessionLogPageQuery } from '../core/session-log/source';
import type { SessionControlStreamOptions } from '../core/session/control-stream';
import type { SessionLog } from '../core/session-log/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The project detail answers the `session_log` flag, which no hook reads any more; no network runs.
let flag: boolean | undefined = true;
const detailCalls: string[] = [];
mock.module('../core/rest/projects-client', () => ({
  getWorkspaceDetail: async (projectId: string) => {
    detailCalls.push(projectId);
    return { project: { project_id: projectId, experimental: flag === undefined ? undefined : { session_log: flag } } };
  },
}));

const { useSyncStore } = await import('../browser/stores/sync-store');
const { setRuntimeCapabilities } = await import('../browser/stores/sandbox-connection-store');
const { setSessionLogThreadLoader, useRetainSessionLog, useSessionLog, useSessionLogOlder, useSessionLogRecord, useSessionLogSync, useSessionLogThread } = await import('./use-session-log');
const { notifyHostSignal } = await import('../core/session/host-signals');
const { createSavedCopyStore, setSavedCopyStore } = await import('../core/session-sync/saved-copy-store');
const v1Convert = await import('../core/session-log/v1');

const log: SessionLog = JSON.parse(readFileSync(join(import.meta.dir, '../../../api-contract/src/__tests__/fixtures/session-log/golden21.v2.json'), 'utf8'));
const PROJECT = 'proj_log';
const SESSION = 'kses_log';
const page = () => {
  const { threads, ...session } = structuredClone(log);
  return { session, generation: 1, threads: threads.map(({ messages: _m, ...head }) => head), thread_id: threads[0]!.thread_id, messages: threads[0]!.messages, has_more: false };
};
const flush = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });

let renderer: ReactTestRenderer | null = null;
function render(node: () => ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Probe() {
    return node() as never;
  }
  act(() => {
    renderer = create(createElement(QueryClientProvider, { client }, createElement(Probe)));
  });
}

beforeEach(() => {
  useSyncStore.getState().reset();
  setRuntimeCapabilities(['session.rewind', 'session.log.v2']);
  flag = true;
  detailCalls.length = 0;
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  setRuntimeCapabilities(null);
});

describe('useSessionLog / useSessionLogThread', () => {
  test('null while the session reads v1; the records once a page is in the store', () => {
    const seen: Array<{ log: SessionLog | null; root: unknown; child: unknown }> = [];
    render(() => {
      const session = { projectId: PROJECT, sessionId: SESSION };
      seen.push({ log: useSessionLog(session), root: useSessionLogThread(session), child: useSessionLogThread(session, log.threads[1]!.thread_id) });
      return null;
    });
    expect(seen.at(-1)).toEqual({ log: null, root: null, child: null });
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const last = seen.at(-1)!;
    expect(last.log!.session_id).toBe(log.session_id);
    expect(last.log!.threads[0]!.messages).toEqual(log.threads[0]!.messages);
    expect(last.root).toBe(last.log!.threads[0]!);
    expect(last.child).toBe(last.log!.threads[1]!);
  });
});

describe('useSessionLogThread prompts: the prompts the log does not hold yet', () => {
  const sentFirst = { message_id: 'msg_initialprompt0000001', prompt_id: null, text: 'first words', attachments: [], author_user_id: null, created_at: '2030-01-01T00:00:01.000Z' };

  test('a booting session (no log, no rows) shows its initial prompt; the log put of the same id replaces it', () => {
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      seen.push(useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, undefined, { prompts: { prompts: [], sent: [sentFirst] } }));
      return null;
    });
    expect(seen.at(-1)!.messages.map((m) => [m.message_id, m.role])).toEqual([['msg_initialprompt0000001', 'user']]);

    const held = { ...log.threads[0]!.messages.find((m) => m.role === 'user')!, message_id: 'msg_initialprompt0000001' };
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, { ...page(), messages: [...page().messages, { ...held, seq: 999 }] }));
    const ids = seen.at(-1)!.messages.map((m) => m.message_id);
    expect(ids.filter((id) => id === 'msg_initialprompt0000001')).toHaveLength(1);
    expect(seen.at(-1)!.messages.find((m) => m.message_id === 'msg_initialprompt0000001')!.seq).toBe(999);
  });

  test('without the option the thread is unchanged (null while nothing is stored)', () => {
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      seen.push(useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }));
      return null;
    });
    expect(seen.at(-1)).toBeNull();
  });
});

describe('useSessionLogThread on v2: throttleMs paces the thread', () => {
  const put = (i: number) => ({ ...log.threads[0]!.messages.at(-1)!, message_id: `msg_zzzpaced${String(i).padStart(2, '0')}`, seq: 1000 + i });
  const apply = (i: number) => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: i, message: put(i) } });

  test('N log events inside one window render at most twice (leading and trailing edge), and the last one lands', async () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    let renders = 0;
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      renders++;
      seen.push(useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, undefined, { throttleMs: 200 }));
      return null;
    });
    expect(seen.at(-1)!.messages).toEqual(log.threads[0]!.messages);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
    });
    const before = renders;
    for (let i = 1; i <= 20; i++) act(() => apply(i));
    // The leading edge shows the first event at once; the other 19 wait for the window.
    expect(renders - before).toBe(1);
    expect(seen.at(-1)!.messages.at(-1)!.message_id).toBe(put(1).message_id);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(renders - before).toBe(2);
    expect(seen.at(-1)!.messages.at(-1)).toEqual(put(20));
  });

  test('a native thread skips the v1 join until a local send arrives', () => {
    const initial = page();
    const id = initial.thread_id;
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, initial));
    const build = useSyncStore.getState().buildSessionMessages;
    let joins = 0;
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    useSyncStore.setState({ buildSessionMessages: (...args) => { joins++; return build(...args); } });
    try {
      render(() => {
        seen.push(useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }));
        return null;
      });
      expect(seen.at(-1)?.messages).toEqual(initial.messages);
      expect(joins).toBe(0);
      const sent = { id: 'msg_local', sessionID: id, role: 'user', time: { created: 4102444800000 }, agent: 'build' };
      const part = { id: 'prt_local', sessionID: id, messageID: sent.id, type: 'text', text: 'sending' };
      act(() => useSyncStore.getState().optimisticAdd(id, sent as never, [part as never]));
      expect(seen.at(-1)?.messages.at(-1)?.message_id).toBe(sent.id);
      expect(joins).toBeGreaterThan(0);
    } finally {
      useSyncStore.setState({ buildSessionMessages: build });
    }
  });

  test('KRTX-2880: N streamed deltas inside one window run the transcript selector once per flush, not once per event', async () => {
    const root = log.threads[0]!;
    const target = root.messages.find((m) => m.blocks.some((b) => b.type === 'text'))!;
    // The target streams: kortixd puts a streaming record before the first delta of a message.
    const streamed = page();
    streamed.messages = streamed.messages.map((m) => (m.message_id === target.message_id ? { ...m, status: 'streaming' as const } : m));
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, streamed));
    // Keep the mixed v1/v2 selector active so its invocation count measures pacing.
    const local = { id: 'msg_paced', sessionID: root.thread_id, role: 'user', time: { created: 4102444800000 }, agent: 'build' };
    act(() => useSyncStore.getState().optimisticAdd(root.thread_id, local as never, []));
    const block = target.blocks.find((b) => b.type === 'text')!;
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      seen.push(useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, undefined, { throttleMs: 200 }));
      return null;
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
    });
    // Every run of the transcript selector reads the v1 rows once.
    const build = useSyncStore.getState().buildSessionMessages;
    let selects = 0;
    useSyncStore.setState({ buildSessionMessages: ((...args: Parameters<typeof build>) => { selects++; return build(...args); }) as typeof build });
    const delta = (i: number) => useSyncStore.getState().applySessionLogEvent(SESSION, {
      type: 'log.block.delta', id: `evt_paced_${i}`,
      properties: { thread_id: root.thread_id, message_id: target.message_id, block_id: block.id, delta: `d${i}` },
    });
    selects = 0;
    // Each frame is two store changes (the activity stamp, then the log). The quiet window's
    // leading edge reads at most twice; the other 49 frames only arm the trailing timer.
    for (let i = 0; i < 50; i++) act(() => delta(i));
    expect(selects).toBeLessThanOrEqual(2);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(selects).toBeGreaterThan(0);
    expect(selects).toBeLessThanOrEqual(3);
    useSyncStore.setState({ buildSessionMessages: build });
    const text = (seen.at(-1)!.messages.find((m) => m.message_id === target.message_id)!.blocks.find((b) => b.id === block.id) as { text: string }).text;
    expect(text).toBe((block as { text: string }).text + Array.from({ length: 50 }, (_, i) => `d${i}`).join(''));
  });

  test('identity: a re-render between ticks, with no store change, returns the same thread', () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    let bump: () => void = () => {};
    render(() => {
      const [, set] = useState(0);
      bump = () => set((n) => n + 1);
      seen.push(useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, undefined, { throttleMs: 200 }));
      return null;
    });
    act(() => bump());
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[0]).not.toBeNull();
    expect(seen.at(-1)).toBe(seen[0]);
  });

  test('the v2 log arriving after mount shows at once, and dropping it returns to the v1 thread', async () => {
    let shown: ReturnType<typeof useSessionLogThread> | undefined;
    render(() => {
      shown = useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, undefined, { throttleMs: 200 });
      return null;
    });
    expect(shown).toBeNull();
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    expect(shown!.messages).toEqual(log.threads[0]!.messages);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
    });
    act(() => useSyncStore.getState().dropSessionLog(SESSION));
    expect(shown).toBeNull();
  });
});

describe('useSessionLog / useSessionLogThread without v2: the fromV1 view of the v1 rows', () => {
  const { fromV1, toV1 } = v1Convert;
  const v1Log = structuredClone(log);
  for (const t of v1Log.threads) t.ext = { ...t.ext, opencode: { version: 'kortix.transcript.v1', native_id: t.thread_id } };
  const v1 = toV1(v1Log);
  const RS = v1.root_id!;
  const rows = v1.rows.filter((r) => r.runtime_session_id === RS).map((r) => ({ info: r.info, parts: r.parts }));
  const session = { projectId: PROJECT, sessionId: SESSION, runtimeSessionId: RS };

  test('source v1: the log equals fromV1 (live) of the rows the v1 hooks render; the root thread is its thread', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    const seen: Array<{ log: ReturnType<typeof useSessionLog>; root: unknown; byId: unknown }> = [];
    render(() => {
      seen.push({ log: useSessionLog(session), root: useSessionLogThread(session), byId: useSessionLogThread(session, RS) });
      return null;
    });
    const last = seen.at(-1)!;
    const expected = fromV1({ session_id: SESSION, root_id: RS, rows: rows.map((r) => ({ runtime_session_id: RS, ...r })) as never }, { live: true });
    expect(last.log!.source).toBe('v1');
    const { source: _source, ...plain } = last.log!;
    expect(plain).toEqual(expected);
    expect(last.root).toBe(last.log!.threads[0]!);
    expect(last.byId).toBe(last.log!.threads[0]!);
  });

  test('throttleMs paces the v1 rows the thread reads, as useSessionMessages paces them', async () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    const seen: Array<string | undefined> = [];
    render(() => {
      seen.push(useSessionLogThread(session, undefined, { throttleMs: 200 })?.messages.at(-1)?.message_id);
      return null;
    });
    expect(seen.at(-1)).toBe(rows.at(-1)!.info.id);
    const send = (id: string) => {
      const info = { id, sessionID: RS, role: 'user', time: { created: Date.now() }, agent: 'build', model: { providerID: 'p', modelID: 'm' } };
      useSyncStore.getState().optimisticAdd(RS, info as never, [{ id: `prt_${id}`, sessionID: RS, messageID: id, type: 'text', text: id } as never]);
    };
    // The first change after a quiet interval shows at once; the next one waits for the window.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
      send('msg_zzzpaced1');
    });
    expect(seen.at(-1)).toBe('msg_zzzpaced1');
    act(() => send('msg_zzzpaced2'));
    expect(seen.at(-1)).toBe('msg_zzzpaced1');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(seen.at(-1)).toBe('msg_zzzpaced2');
  });

  test('identity: a re-render with no store change returns the same log, thread and messages', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    const seen: Array<ReturnType<typeof useSessionLog>> = [];
    let bump: () => void = () => {};
    render(() => {
      const [, set] = useState(0);
      bump = () => set((n) => n + 1);
      seen.push(useSessionLog(session));
      return null;
    });
    act(() => bump());
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[0]).not.toBeNull();
    expect(seen.at(-1)).toBe(seen[0]);
  });

  test('with a v2 log a v1 row change re-renders no consumer (the v1 fallback is not computed)', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    let renders = 0;
    const seen: Array<{ log: ReturnType<typeof useSessionLog>; root: unknown }> = [];
    render(() => {
      renders++;
      seen.push({ log: useSessionLog(session), root: useSessionLogThread(session) });
      return null;
    });
    expect(seen.at(-1)!.log!.source).toBe('v2');
    const before = renders;
    // The v1 store gets a new row set for the same runtime session (a v1 frame while v2 is read).
    act(() => useSyncStore.getState().hydrate(RS, rows.slice(0, -1) as never));
    expect(renders).toBe(before);
    expect(seen.at(-1)!.log!.source).toBe('v2');
  });

  test('an optimistic send shows as the thread\'s last message on v1 and on v2, until the log holds it', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      seen.push(useSessionLogThread(session));
      return null;
    });
    const sent = { id: 'msg_zzzoptimistic', sessionID: RS, role: 'user', time: { created: Date.now() }, agent: 'build', model: { providerID: 'p', modelID: 'm' } };
    const part = { id: 'prt_zzzoptimistic', sessionID: RS, messageID: sent.id, type: 'text', text: 'just sent' };
    act(() => useSyncStore.getState().optimisticAdd(RS, sent as never, [part as never]));
    expect(seen.at(-1)!.messages.at(-1)).toMatchObject({ message_id: sent.id, role: 'user', status: 'complete', blocks: [{ type: 'text', text: 'just sent' }] });
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const v2 = seen.at(-1)!;
    expect(v2.messages.at(-1)).toMatchObject({ message_id: sent.id, role: 'user', status: 'complete', blocks: [{ type: 'text', text: 'just sent' }] });
    expect(v2.messages.slice(0, -1)).toEqual(log.threads[0]!.messages);
    // The log's put of the same id replaces it: the v1 row stays out.
    const put = { ...log.threads[0]!.messages.at(-1)!, message_id: sent.id, seq: 999 };
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 1, message: put } }));
    expect(seen.at(-1)!.messages.at(-1)).toEqual(put);
  });

  test('a re-minted optimistic send (a different echo id) leaves once the log holds the echo id', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      seen.push(useSessionLogThread(session));
      return null;
    });
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const stub = { id: 'msg_zzzstub', sessionID: RS, role: 'user', time: { created: Date.now() }, agent: 'build', model: { providerID: 'p', modelID: 'm' } };
    act(() => useSyncStore.getState().optimisticAdd(RS, stub as never, [{ id: 'prt_zzzstub', sessionID: RS, messageID: stub.id, type: 'text', text: 'sent' } as never]));
    expect(seen.at(-1)!.messages.at(-1)!.message_id).toBe(stub.id);
    // The control plane re-mints the prompt: the inbox announces the echo id, then the log's put arrives under it.
    act(() => useSyncStore.getState().registerOptimisticEcho(RS, stub.id, 'msg_zzzecho'));
    const put = { ...log.threads[0]!.messages.at(-1)!, message_id: 'msg_zzzecho', seq: 999 };
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 1, message: put } }));
    const ids = seen.at(-1)!.messages.map((m) => m.message_id);
    expect(ids.at(-1)).toBe('msg_zzzecho');
    expect(ids).not.toContain(stub.id);
  });

  test('prompts option: the inbox row (and sent) names the re-mint, so the SDK pairs the optimistic send itself; the log copy shows once', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const stub = { id: 'msg_zzzhost', sessionID: RS, role: 'user', time: { created: Date.now() }, agent: 'build', model: { providerID: 'p', modelID: 'm' } };
    act(() => useSyncStore.getState().optimisticAdd(RS, stub as never, [{ id: 'prt_zzzhost', sessionID: RS, messageID: stub.id, type: 'text', text: 'sent' } as never]));
    const at = new Date().toISOString();
    // Delivered: the row left the inbox; `sent` names both ids until the log holds the new one.
    const inbox = {
      prompts: [],
      sent: [{ message_id: 'msg_zzzreminted', wire_message_id: stub.id, prompt_id: 'p1', text: 'sent', attachments: [], author_user_id: null, created_at: at }],
    };
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      seen.push(useSessionLogThread(session, undefined, { prompts: inbox }));
      return null;
    });
    // One copy while the log lacks it: the optimistic one (the sent entry names its wire id).
    expect(seen.at(-1)!.messages.filter((m) => m.role === 'user' && (m.blocks[0] as { text?: string })?.text === 'sent')).toHaveLength(1);
    const put = { ...log.threads[0]!.messages.at(-1)!, message_id: 'msg_zzzreminted', seq: 999 };
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 1, message: put } }));
    const ids = seen.at(-1)!.messages.map((m) => m.message_id);
    expect(ids.at(-1)).toBe('msg_zzzreminted');
    expect(ids).not.toContain(stub.id);
  });

  test('null without a runtime session id; source v2 once a page is in the store', () => {
    act(() => useSyncStore.getState().hydrate(RS, rows as never));
    const seen: Array<{ none: unknown; log: ReturnType<typeof useSessionLog> }> = [];
    render(() => {
      seen.push({ none: useSessionLog({ projectId: PROJECT, sessionId: SESSION }), log: useSessionLog(session) });
      return null;
    });
    expect(seen.at(-1)!.none).toBeNull();
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    expect(seen.at(-1)!.log!.source).toBe('v2');
    expect(seen.at(-1)!.log!.session_id).toBe(log.session_id);
  });
});

describe('useSessionLogSync: negotiation, the first page and the stream', () => {
  type Joined = { options: Record<string, any>; closed: boolean };
  let joined: Joined[] = [];
  const joinStream = (options: SessionControlStreamOptions) => {
    const entry: Joined = { options, closed: false };
    joined.push(entry);
    return { close: () => { entry.closed = true; } };
  };
  beforeEach(() => {
    joined = [];
    setSavedCopyStore(null);
  });
  const v1Page = () => {
    const p = page();
    for (const t of p.threads) t.ext = { opencode: { version: 'kortix.transcript.v1', native_id: t.thread_id } };
    return p;
  };
  // Timed retries the hook scheduled, run by hand: no test waits on the real clock.
  let timers: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const schedule = (run: () => void, ms: number) => {
    const timer = { ms, run, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  };
  const runTimers = async () => {
    const due = timers.filter((t) => !t.cancelled);
    timers = [];
    for (const t of due) act(() => t.run());
    await flush();
  };
  beforeEach(() => {
    timers = [];
  });
  type LivePage = ((query: { limit: number }) => Promise<unknown>) | null;
  /**
   * `livePage`: the box's page as the API reads it for `GET …/log?live=1`. With it the box is
   * ready, and the loader answers a live read the way the API does: the box's page
   * (`source: 'box'`), else (no page, a failure) its stored page (`source: 'store'`).
   */
  const viaApi = (loader: LoadSessionLogPage | null | undefined, livePage: LivePage): LoadSessionLogPage | null | undefined =>
    !loader || !livePage
      ? loader
      : async (projectId, sessionId, query, signal) => {
          if (!query.live) return loader(projectId, sessionId, query, signal);
          const box = await livePage({ limit: query.limit ?? 40 }).catch(() => null);
          // A cancelled request answers nothing: the API's fallback never reaches the client.
          if (signal?.aborted) throw new DOMException('The read was cancelled', 'AbortError');
          if (box) return { ...(box as SessionLogPage), source: 'box' };
          const stored = await loader(projectId, sessionId, query, signal);
          return stored && typeof stored === 'object' ? { ...(stored as SessionLogPage), source: 'store' } : stored;
        };
  function mount(options: { enabled?: boolean; loader?: LoadSessionLogPage | null; livePage?: LivePage; boxReady?: boolean; deadlines?: boolean }) {
    const state = { dialect: '', setBoxReady: (_: boolean) => {} };
    // Built once: a new loader on each render would restart the read.
    const loader = viaApi(options.loader, options.livePage ?? null);
    render(() => {
      const [boxReady, setBoxReady] = useState(options.boxReady ?? !!options.livePage);
      state.setBoxReady = setBoxReady;
      state.dialect = useSessionLogSync(PROJECT, SESSION, { enabled: options.enabled ?? true, loader, boxReady, joinStream, schedule, ...(options.deadlines ? { readSchedule: schedule } : {}) });
      return null;
    });
    return state;
  }
  function deferredPage() {
    let resolve: (page: SessionLogPage | null) => void = () => { throw new Error('not initialized'); };
    const promise = new Promise<SessionLogPage | null>((done) => { resolve = done; });
    return { promise, resolve };
  }
  test('KRTX-5046: disposal aborts pending stored and live reads without repainting', async () => {
    for (const live of [false, true]) {
      const pending = deferredPage();
      let signal: AbortSignal | undefined;
      const loader: LoadSessionLogPage = async (_p, _s, query, abort) => {
        signal = abort;
        return !!query.live === live ? pending.promise : page();
      };
      mount({ loader, boxReady: live });
      await flush();
      act(() => renderer?.unmount());
      renderer = null;
      expect(signal?.aborted).toBe(true);
      await act(async () => pending.resolve(page()));
      await flush();
      expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();
    }
  });

  test('disposing one of two readers preserves the remaining reader transcript', async () => {
    let removeFirst = () => {};
    function Reader() {
      useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, joinStream, schedule });
      return null;
    }
    const loader: LoadSessionLogPage = async () => page();
    render(() => {
      const [first, setFirst] = useState(true);
      removeFirst = () => setFirst(false);
      return createElement('div', null, first ? createElement(Reader, { key: 'first' }) : null, createElement(Reader, { key: 'second' }));
    });
    await flush();
    const expected = page().messages.map((message) => [message.message_id, message.blocks]);
    expect(heldMessages().map((message) => [message.message_id, message.blocks])).toEqual(expected);
    act(() => removeFirst());
    await flush();
    expect(heldMessages().map((message) => [message.message_id, message.blocks])).toEqual(expected);
  });

  test('KRTX-5860: a reader hidden in an Activity keeps the older pages it read while the log is retained; the release drops it', async () => {
    const all = () => structuredClone(log.threads[0]!.messages);
    // The newest page lacks the first 4 messages; an older page (`before_seq`) answers them.
    const loader: LoadSessionLogPage = async (_p, _s, query) =>
      query.before_seq !== undefined ? { ...page(), messages: all().slice(0, 4), has_more: false } : { ...page(), messages: all().slice(4), has_more: true };
    const view = { loadOlder: async () => {}, show: (_: boolean) => {}, keep: (_: boolean) => {} };
    function Reader() {
      useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, joinStream, schedule });
      view.loadOlder = useSessionLogOlder({ projectId: PROJECT, sessionId: SESSION }, undefined, { loader }).loadOlder;
      return null;
    }
    function Kept() {
      useRetainSessionLog(SESSION);
      return null;
    }
    render(() => {
      const [visible, setVisible] = useState(true);
      const [kept, setKept] = useState(true);
      view.show = setVisible;
      view.keep = setKept;
      return kept ? createElement('div', null, createElement(Kept), createElement(Activity, { mode: visible ? 'visible' : 'hidden', children: createElement(Reader) })) : null;
    });
    await flush();
    await act(async () => { await view.loadOlder(); });
    const ids = () => heldMessages().map((message) => message.message_id);
    const every = all().map((message) => message.message_id);
    expect(ids()).toEqual(every);

    act(() => view.show(false));
    await flush();
    // Hidden: the reader's stream is closed, the transcript stays.
    expect(joined.every((entry) => entry.closed)).toBe(true);
    expect(ids()).toEqual(every);

    act(() => view.show(true));
    await flush();
    expect(ids()).toEqual(every);

    act(() => view.keep(false));
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();
  });

  test('KRTX-6064: a session left mid-turn and reopened paints its prompt before any read answers; the streaming reply and a queued prompt do not come back', async () => {
    setSavedCopyStore(createSavedCopyStore({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, userId: 'u1' }));
    const { thread_id: thread, messages } = page();
    const [prompt, reply] = [messages.find((m) => m.role === 'user'), messages.find((m) => m.role === 'assistant')];
    if (!prompt || !reply) throw new Error('the fixture holds no exchange');
    const seq = messages.length + 1;
    const put = (message: typeof prompt, rev: number) =>
      act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev, message } }));
    mount({ loader: async () => ({ ...page(), has_more: true }) });
    await flush();
    put({ ...prompt, message_id: 'msg_running', seq: seq + 1 }, 1);
    put({ ...reply, message_id: 'msg_step', reply_to: 'msg_running', seq: seq + 2 }, 2);
    put({ ...reply, message_id: 'msg_streaming', reply_to: 'msg_running', seq: seq + 3, status: 'streaming', completed_at: null }, 3);
    put({ ...prompt, message_id: 'msg_queued', seq: Number.MAX_SAFE_INTEGER }, 4);
    const left = heldMessages();
    expect(left.slice(-4).map((m) => m.message_id)).toEqual(['msg_running', 'msg_step', 'msg_streaming', 'msg_queued']);
    act(() => renderer?.unmount());
    renderer = null;
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();

    mount({ loader: () => new Promise(() => {}) });
    expect(heldMessages()).toEqual(left.slice(0, -2));
    expect(useSyncStore.getState().sessionLogs[SESSION]?.older[thread]).toBe(true);
  });

  test('reconnect fills a missed interval larger than the newest page', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 100 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_recovery${String(index).padStart(12, '0')}`, seq: index + 1 }));
    let reconnected = false;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      const available = reconnected ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), messages, has_more: eligible.length > messages.length };
    };
    mount({ loader });
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.slice(0, 40).map((message) => message.message_id));
    reconnected = true;
    act(() => latestStream().onConnectionChange?.(false));
    act(() => latestStream().onConnectionChange?.(true));
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('a disjoint box tail does not claim that a lagging journal covered its missing interval', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 200 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_lag${String(index).padStart(17, '0')}`, seq: index + 1 }));
    let storedCount = 40;
    let live = false;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      const box = !!query.live && live;
      const available = box ? records : records.slice(0, storedCount);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), source: box ? 'box' : 'store', messages, has_more: eligible.length > messages.length };
    };
    mount({ loader });
    await flush();
    live = true;
    storedCount = 100;
    const reconnect = () => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); };
    act(reconnect);
    await flush();
    expect(heldMessages().map((message) => message.seq)).toEqual([...records.slice(0, 100), ...records.slice(160)].map((message) => message.seq));
    storedCount = 200;
    act(reconnect);
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('box-only initialization still reconciles a journal that appears after a disconnect', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 100 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_initialbox${String(index).padStart(10, '0')}`, seq: index + 1 }));
    let advanced = false;
    let journal = false;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      if (!query.live && !journal) throw new Error('journal not available');
      const available = advanced ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), source: query.live ? 'box' : 'store', messages, has_more: eligible.length > messages.length };
    };
    mount({ loader, boxReady: true });
    await flush();
    advanced = true;
    const reconnect = () => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); };
    act(reconnect);
    await flush();
    journal = true;
    act(reconnect);
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('a disjoint live tail retries durable coverage on settlement without another host signal', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 100 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_settle${String(index).padStart(14, '0')}`, seq: index + 1 }));
    let advanced = false;
    let storedCount = 40;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      const box = !!query.live && advanced;
      const available = box ? records : records.slice(0, storedCount);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), source: box ? 'box' : 'store', messages, has_more: eligible.length > messages.length };
    };
    mount({ loader });
    await flush();
    advanced = true;
    act(() => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); });
    await flush();
    expect(heldMessages()).toHaveLength(80);
    storedCount = 100;
    await runTimers();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
  });

  test('durable coverage retries exhaust after three attempts and disposal cancels pending work', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 100 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_bounded${String(index).padStart(13, '0')}`, seq: index + 1 }));
    let advanced = false;
    let reads = 0;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      reads += 1;
      const box = !!query.live && advanced;
      const available = box ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), source: box ? 'box' : 'store', messages, has_more: eligible.length > messages.length };
    };
    mount({ loader });
    await flush();
    advanced = true;
    const reconnect = () => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); };
    act(reconnect);
    await flush();
    for (const delay of [2_000, 10_000, 30_000]) {
      expect(timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([delay]);
      await runTimers();
    }
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
    const exhausted = reads;
    await runTimers();
    expect(reads).toBe(exhausted);
    act(reconnect);
    await flush();
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(1);
    act(() => renderer?.unmount());
    renderer = null;
    const disposed = reads;
    expect(timers.every((timer) => timer.cancelled)).toBe(true);
    await runTimers();
    expect(reads).toBe(disposed);
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();
  });

  test('a staggered second reader bridges shared history before the first reader leaves', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 200 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_shared${String(index).padStart(14, '0')}`, seq: index + 1 }));
    let advanced = false;
    let addSecond = () => {};
    let removeFirst = () => {};
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      const available = advanced ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), messages, has_more: eligible.length > messages.length };
    };
    function Reader() { useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, joinStream, schedule }); return null; }
    render(() => {
      const [first, setFirst] = useState(true);
      const [second, setSecond] = useState(false);
      addSecond = () => setSecond(true);
      removeFirst = () => setFirst(false);
      return createElement('div', null, first ? createElement(Reader, { key: 'a' }) : null, second ? createElement(Reader, { key: 'b' }) : null);
    });
    await flush();
    advanced = true;
    act(addSecond);
    await flush();
    act(removeFirst);
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('a delayed box page from one reader cannot erase another reader newer stored recovery', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 200 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_order${String(index).padStart(15, '0')}`, seq: index + 1 }));
    const pending = deferredPage();
    let advanced = false;
    let addSecond = () => {};
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      if (query.live && !advanced) return pending.promise;
      const available = advanced ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), source: 'store', messages, has_more: eligible.length > messages.length };
    };
    function Reader({ boxReady = false }: { boxReady?: boolean }) {
      useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, boxReady, joinStream, schedule });
      return null;
    }
    render(() => {
      const [second, setSecond] = useState(false);
      addSecond = () => setSecond(true);
      return createElement('div', null, createElement(Reader, { key: 'a', boxReady: true }), second ? createElement(Reader, { key: 'b' }) : null);
    });
    await flush();
    advanced = true;
    act(addSecond);
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
    await act(async () => pending.resolve({ ...page(), source: 'box', messages: records.slice(0, 40), has_more: false }));
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('a runtime tail put cannot suppress recovery of the missed stored interval', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 100 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_tail${String(index).padStart(16, '0')}`, seq: index + 1 }));
    let reconnected = false;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      const available = reconnected ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), messages, has_more: eligible.length > messages.length };
    };
    mount({ loader });
    await flush();
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 999, message: records[99]! } }));
    reconnected = true;
    act(() => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); });
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('a failed bridge retains the old window and a later reconnect retries the gap', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 100 }, (_, index) => ({ ...structuredClone(template), message_id: `msg_bridge${String(index).padStart(14, '0')}`, seq: index * 2 + 1 }));
    let reconnected = false;
    let bridgeAvailable = false;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      if (query.before_seq !== undefined && !bridgeAvailable) throw new Error('bridge offline');
      const available = reconnected ? records : records.slice(0, 40);
      const eligible = available.filter((message) => query.before_seq === undefined || message.seq < query.before_seq);
      const messages = eligible.slice(-(query.limit ?? 40));
      return { ...page(), messages, has_more: eligible.length > messages.length };
    };
    mount({ loader });
    await flush();
    reconnected = true;
    const reconnect = () => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); };
    act(reconnect);
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.slice(0, 40).map((message) => message.message_id));
    bridgeAvailable = true;
    act(reconnect);
    await flush();
    expect(heldMessages().map((message) => message.message_id)).toEqual(records.map((message) => message.message_id));
  });

  test('a gap of thousands of messages reads a bounded number of pages and leaves no hole', async () => {
    const template = page().messages.find((message) => message.role === 'assistant')!;
    const records = Array.from({ length: 9_000 }, (_, index) => ({ ...template, message_id: `msg_far${String(index).padStart(17, '0')}`, seq: index + 1 }));
    let reconnected = false;
    let reads = 0;
    const loader: LoadSessionLogPage = async (_project, _session, query) => {
      reads++;
      const end = query.before_seq === undefined ? (reconnected ? records.length : 40) : query.before_seq - 1;
      const messages = records.slice(Math.max(0, end - (query.limit ?? 40)), end);
      return { ...page(), messages, has_more: end > messages.length };
    };
    mount({ loader });
    await flush();
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 999, message: records.at(-1)! } }));
    reconnected = true;
    reads = 0;
    act(() => { latestStream().onConnectionChange?.(false); latestStream().onConnectionChange?.(true); });
    for (let i = 0; i < 12; i++) await flush();
    expect(reads).toBeLessThanOrEqual(25);
    const seqs = heldMessages().map((message) => message.seq);
    expect(seqs.at(-1)).toBe(9_000);
    expect(seqs[0]).toBeGreaterThan(40);
    expect(seqs.every((seq, index) => index === 0 || seq === seqs[index - 1]! + 1)).toBe(true);
    expect(Object.values(useSyncStore.getState().sessionLogs[SESSION]!.older)).toContain(true);
  });

  test('KRTX-5046: disposal cancels pending retries', async () => {
    let reads = 0;
    mount({ loader: async () => { reads++; throw new Error('offline'); } });
    await flush();
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(1);
    act(() => renderer?.unmount());
    renderer = null;
    expect(timers.every((timer) => timer.cancelled)).toBe(true);
    await runTimers();
    expect(reads).toBe(1);
  });

  test('KRTX-5046: replacing the loader disposes the old read before the new answer', async () => {
    const pending = deferredPage();
    const first: LoadSessionLogPage = () => pending.promise;
    const second: LoadSessionLogPage = async () => userPage();
    let replace = (_loader: LoadSessionLogPage) => {};
    render(() => {
      const [loader, setLoader] = useState<LoadSessionLogPage>(() => first);
      replace = (next) => setLoader(() => next);
      useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, joinStream, schedule });
      return null;
    });
    await flush();
    act(() => replace(second));
    await flush();
    const held = useSyncStore.getState().sessionLogs[SESSION];
    expect(held).toBeDefined();
    await act(async () => pending.resolve(page()));
    await flush();
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBe(held);
  });

  const userPage = (): SessionLogPage => ({ ...page(), messages: page().messages.filter((m) => m.role === 'user') });
  // What a user-only page settles to: every reply inside its span leaves; the reply after its
  // last seq is newer than the page (the journal had not posted it) and stays.
  const settledByUserPage = () => [...userPage().messages, page().messages.at(-1)!];
  const latestStream = () => {
    const entry = joined.at(-1);
    if (!entry) throw new Error('stream not joined');
    return entry.options;
  };
  const heldMessages = () => Object.values(useSyncStore.getState().sessionLogs[SESSION]?.messages ?? {}).flat();
  const ended = (token: string) => ({ type: 'kortix.control.turn', payload: { last_ended: { turn_token: token } } });

  // Replies vanish until a hard refresh: the box page delivered the newest turns, a box read
  // then failed, and each re-read (a resync, a reconnect, a visible tab, a turn end) fell back
  // to the API page, which lags the box by the journal. That page settled every newer reply away.
  test('a lagging API page read after a failed box read keeps the replies the box page delivered', async () => {
    const lagging = (): SessionLogPage => ({ ...page(), messages: page().messages.slice(0, -4) });
    let boxUp = true;
    let shown: ReturnType<typeof useSessionLogThread> = null;
    const loader: LoadSessionLogPage = async () => lagging();
    const livePage = async () => (boxUp ? page() : null);
    const api = viaApi(loader, livePage);
    render(() => {
      useSessionLogSync(PROJECT, SESSION, { enabled: true, loader: api, boxReady: true, joinStream, schedule });
      shown = useSessionLogThread({ projectId: PROJECT, sessionId: SESSION });
      return null;
    });
    const replies = () => shown?.messages.filter((m) => m.role === 'assistant').map((m) => m.message_id) ?? [];
    const all = page().messages.filter((m) => m.role === 'assistant').map((m) => m.message_id);
    await flush();
    expect(replies()).toEqual(all);
    boxUp = false;
    act(() => latestStream().onRuntimeResync());
    await flush();
    act(() => latestStream().onControl(ended('first')));
    act(() => latestStream().onControl(ended('second')));
    await flush();
    await runTimers();
    expect(replies()).toEqual(all);
  });

  test('the box page answers for the tail: a reply the box no longer holds leaves on its next read', async () => {
    let box = page();
    const livePage = async () => box;
    mount({ loader: async () => page(), livePage });
    await flush();
    expect(heldMessages()).toEqual(page().messages);
    box = { ...page(), messages: page().messages.slice(0, -1) };
    act(() => latestStream().onRuntimeResync());
    await flush();
    expect(heldMessages()).toEqual(page().messages.slice(0, -1));
  });

  // The API answers the stored log in place of a box page of an older generation (a zombie box);
  // a stale page that reaches the client anyway changes nothing.
  test('a stale box page (an older generation) answering a live read changes nothing', async () => {
    const loader: LoadSessionLogPage = async () => ({ ...page(), generation: 2 });
    const livePage = async () => ({ ...page(), generation: 1, messages: page().messages.slice(0, -1) });
    mount({ loader, livePage });
    await flush();
    expect(heldMessages()).toEqual(page().messages);
    act(() => latestStream().onRuntimeResync());
    await flush();
    expect(heldMessages()).toEqual(page().messages);
  });

  test('a stale API page (an older generation) is not applied and does not replace the saved copy', async () => {
    const data = new Map<string, string>();
    const copies = createSavedCopyStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }, userId: 'u1' });
    setSavedCopyStore(copies);
    let generation = 2;
    mount({ loader: async () => ({ ...page(), generation, messages: generation === 2 ? page().messages : page().messages.slice(0, -1) }) });
    await flush();
    generation = 1;
    act(() => latestStream().onRuntimeResync());
    await flush();
    expect(heldMessages()).toEqual(page().messages);
    expect((await copies.read(PROJECT, SESSION))?.generation).toBe(2);
  });

  test('KRTX-4973: newer failed read does not discard a successful page during log traffic', async () => {
    let reads = 0;
    const pending = deferredPage();
    const loader: LoadSessionLogPage = async () => {
      reads++;
      if (reads === 1) return page();
      if (reads === 2) return pending.promise;
      throw new Error('newer read failed');
    };
    mount({ loader });
    await flush();
    const stream = latestStream();
    act(() => stream.onRuntimeResync());
    await flush();
    act(() => stream.onRuntimeResync());
    await flush();
    act(() => stream.onRuntimeEvent({ type: 'log.state', properties: { rev: 100, session: {} } }));
    await act(async () => pending.resolve(userPage()));
    await flush();
    expect(heldMessages()).toEqual(settledByUserPage());
  });

  test('KRTX-4973: failed and incomplete turn-end reads recover the assistant in the thread hook', async () => {
    // The turn-end read fails once; every read before the journal commits is incomplete.
    let reads = 0;
    let committed = false;
    let shown: ReturnType<typeof useSessionLogThread> = null;
    const loader: LoadSessionLogPage = async () => {
      reads++;
      if (reads === 2) throw new Error('temporary read failure');
      return committed ? page() : userPage();
    };
    render(() => {
      useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, joinStream, schedule });
      shown = useSessionLogThread({ projectId: PROJECT, sessionId: SESSION });
      return null;
    });
    const roles = () => shown?.messages.map((m) => m.role) ?? [];
    await flush();
    act(() => latestStream().onControl(ended('old')));
    act(() => latestStream().onControl(ended('new')));
    await flush();
    expect(roles()).not.toContain('assistant');
    await runTimers();
    expect(roles()).not.toContain('assistant');
    committed = true;
    await runTimers();
    expect(roles()).toContain('assistant');
  });

  test('KRTX-4973: initial last_ended recovers a reply committed after the first page', async () => {
    let committed = false;
    const loader: LoadSessionLogPage = async () => committed ? page() : userPage();
    mount({ loader });
    await flush();
    act(() => latestStream().onControl(ended('already-ended')));
    committed = true;
    await runTimers();
    expect(heldMessages()).toEqual(page().messages);
  });

  test('foreground retries initial history after its timed failures exhaust', async () => {
    let available = false;
    mount({ loader: async () => { if (!available) throw new Error('offline'); return page(); } });
    await flush();
    for (let retry = 0; retry < 3; retry += 1) await runTimers();
    expect(heldMessages()).toEqual([]);
    available = true;
    act(() => notifyHostSignal('visible'));
    await flush();
    expect(heldMessages()).toEqual(page().messages);
  });

  test('KRTX-4973: initial completed snapshot renegotiates after initial failures exhaust', async () => {
    let reads = 0;
    let state = '';
    const outcomes: string[] = [];
    const loader: LoadSessionLogPage = async () => {
      reads++;
      if (reads <= 4) throw new Error('initial read unavailable');
      return page();
    };
    render(() => {
      state = useSessionLogSync(PROJECT, SESSION, {
        enabled: true, loader, joinStream, schedule,
        onRead: (outcome) => { outcomes.push(outcome); },
      });
      return null;
    });
    await flush();
    for (let retry = 0; retry < 3; retry++) await runTimers();
    expect(reads).toBe(4);
    expect(state).toBe('missing');
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
    act(() => latestStream().onControl(ended('completed-before-join')));
    await runTimers();
    expect(reads).toBe(5);
    expect(state).toBe('v2');
    expect(latestStream().schema).toBe('v2');
    expect(latestStream().runtime).toBe(true);
    expect(outcomes.at(-1)).toBe('page');
    expect(heldMessages()).toEqual(page().messages);
    await runTimers();
    await runTimers();
    expect(reads).toBe(7);
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
  });

  test('KRTX-4973: incomplete pages exhaust only three delayed follow-ups', async () => {
    let reads = 0;
    const loader: LoadSessionLogPage = async () => { reads++; return userPage(); };
    mount({ loader });
    await flush();
    act(() => latestStream().onControl(ended('old')));
    act(() => latestStream().onControl(ended('new')));
    await flush();
    for (const ms of [2000, 10000, 30000]) {
      expect(timers.filter((t) => !t.cancelled).map((t) => t.ms)).toEqual([ms]);
      await runTimers();
    }
    expect(reads).toBe(5);
    expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
  });

  for (const source of ['runtime', 'api']) {
    test(`KRTX-4973: switch established v2 cancels settlement and pending ${source} read`, async () => {
      const pending = deferredPage();
      let reads = 0;
      let liveReads = 0;
      let switchSession: (id: string) => void = () => { throw new Error('not mounted'); };
      // The old session's reads: the new session's own reads (and the API's fallback for them) are not the subject.
      const loader: LoadSessionLogPage = async (_project, id) => {
        if (id !== SESSION) return page();
        reads++;
        return source === 'api' && reads > 1 ? pending.promise : page();
      };
      const livePage = async () => ++liveReads === 1 ? page() : pending.promise;
      const api = source === 'runtime' ? viaApi(loader, livePage) : loader;
      render(() => {
        const [id, setId] = useState(SESSION);
        switchSession = setId;
        useSessionLogSync(PROJECT, id, { enabled: true, loader: api, boxReady: source === 'runtime', joinStream, schedule });
        return null;
      });
      await flush();
      const stream = latestStream();
      act(() => stream.onControl(ended('old')));
      act(() => stream.onRuntimeResync());
      await flush();
      act(() => stream.onControl(ended('new')));
      act(() => switchSession('kses_other'));
      await flush();
      const before = [reads, liveReads];
      await act(async () => pending.resolve(page()));
      await flush();
      await runTimers();
      expect([reads, liveReads]).toEqual(before);
      expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();
      expect(useSyncStore.getState().sessionLogs.kses_other).toBeDefined();
      expect(timers.filter((t) => !t.cancelled)).toHaveLength(0);
    });
  }

  test('KRTX-4973: current authoritative pages still remove absent unrevisioned messages inside their span; a reply after the last seq stays', async () => {
    let newest: SessionLogPage = page();
    const loader: LoadSessionLogPage = async () => newest;
    mount({ loader });
    await flush();
    newest = userPage();
    act(() => latestStream().onRuntimeResync());
    await flush();
    expect(heldMessages()).toEqual(settledByUserPage());
  });

  const failure = (status: number, fields: { code?: string; retryAfter?: string } = {}) =>
    Object.assign(new Error(`HTTP ${status}`), {
      status,
      code: fields.code ?? String(status),
      response: new Response(null, { status, headers: fields.retryAfter ? { 'retry-after': fields.retryAfter } : {} }),
    });
  async function paintDeviceCopy() {
    const data = new Map<string, string>();
    const store = createSavedCopyStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }, userId: 'u1' });
    setSavedCopyStore(store);
    const saved = v1Page();
    saved.messages = saved.messages.slice(0, 3);
    await store.write(PROJECT, SESSION, saved);
  }

  test('a failed read (500, a bare 404, the network) keeps the device copy painted and retries after 2 s, 10 s and 30 s, then only at a turn end', async () => {
    await paintDeviceCopy();
    let calls = 0;
    const errors = [failure(500), failure(404), new TypeError('Failed to fetch'), failure(500)];
    const state = mount({ loader: async () => { throw errors[calls++] ?? failure(500); } });
    await flush();
    expect(calls).toBe(1);
    // The copy on screen stays: a failed read is not "this session has no log".
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(3);
    expect(timers.map((t) => t.ms)).toEqual([2_000]);
    await runTimers();
    expect(calls).toBe(2);
    expect(timers.map((t) => t.ms)).toEqual([10_000]);
    await runTimers();
    expect(calls).toBe(3);
    expect(timers.map((t) => t.ms)).toEqual([30_000]);
    await runTimers();
    expect(calls).toBe(4);
    // Bounded: no fourth timed retry. The copy is still painted.
    expect(timers).toEqual([]);
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(3);
    expect(state.dialect).not.toBe('v1');
  });

  test('a timed retry that lands: the page replaces the copy and the stream switches to schema v2', async () => {
    await paintDeviceCopy();
    let calls = 0;
    const state = mount({ loader: async () => { calls++; if (calls === 1) throw failure(500); return v1Page(); } });
    await flush();
    expect(joined.some((j) => j.options.schema === 'v2')).toBe(false);
    await runTimers();
    expect(calls).toBe(2);
    expect(state.dialect).toBe('v2');
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(log.threads[0]!.messages.length);
    expect(joined.at(-1)!.options.schema).toBe('v2');
  });

  test('503 session_log_converting with Retry-After: the retry waits Retry-After, at most 60 s', async () => {
    for (const [retryAfter, ms] of [['20', 20_000], ['600', 60_000]] as const) {
      timers = [];
      mount({ loader: async () => { throw failure(503, { code: 'session_log_converting', retryAfter }); } });
      await flush();
      expect(timers.map((t) => t.ms)).toEqual([ms]);
      act(() => renderer?.unmount());
      renderer = null;
    }
  });

  test('404 session_log_missing (no log yet) is read again on a backoff, 3 s up to every 30 s, until the log exists', async () => {
    // A view (`useSessionView`) joins the stream without the full control state, so it never
    // sees the turn end that used to be the only re-read: a sub-agent's row stayed empty
    // after the agent finished (measured in the TUI, 2026-11-02).
    let calls = 0;
    let stored = false;
    const state = mount({ loader: async () => { calls++; if (!stored) throw failure(404, { code: 'session_log_missing' }); return v1Page(); } });
    await flush();
    expect(state.dialect).toBe('missing');
    expect(timers.map((t) => t.ms)).toEqual([3_000]);
    await runTimers();
    expect(calls).toBe(2);
    expect(timers.map((t) => t.ms)).toEqual([5_000]);
    await runTimers();
    await runTimers();
    await runTimers();
    expect(timers.map((t) => t.ms)).toEqual([30_000]);
    await runTimers();
    expect(timers.map((t) => t.ms)).toEqual([30_000]);
    stored = true;
    await runTimers();
    expect(state.dialect).toBe('v2');
    expect(timers).toEqual([]);
  });

  test('unmount cancels a pending timed retry', async () => {
    mount({ loader: async () => { throw failure(500); } });
    await flush();
    expect(timers).toHaveLength(1);
    act(() => renderer?.unmount());
    renderer = null;
    expect(timers[0]!.cancelled).toBe(true);
  });

  test('v2 on a fromV1 thread: the page goes in the store, the stream switches to schema v2, and unmount drops both', async () => {
    const calls: unknown[][] = [];
    const state = mount({ loader: async (...args) => { calls.push(args.slice(0, 3)); return v1Page(); } });
    await flush();
    expect(state.dialect).toBe('v2');
    expect(calls).toEqual([[PROJECT, SESSION, { limit: 40 }]]);
    expect(useSyncStore.getState().sessionLogs[SESSION]!.session.session_id).toBe(log.session_id);
    expect(joined.map((j) => [j.options.projectId, j.options.sessionId, j.options.schema])).toEqual([[PROJECT, SESSION, 'v2']]);
    // The `log.*` frames ride the runtime channel: a view (`useSessionView`) has no other
    // runtime subscriber, and without this its thread froze at the first page.
    expect(joined[0]!.options.runtime).toBe(true);
    act(() => renderer?.unmount());
    renderer = null;
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();
    expect(joined[0]!.closed).toBe(true);
  });

  test('a stream reconnect re-reads the first page (frames in the gap are not replayed)', async () => {
    let calls = 0;
    mount({ loader: async () => { calls++; return v1Page(); } });
    await flush();
    act(() => joined[0]!.options.onConnectionChange(true));
    await flush();
    expect(calls).toBe(1);
    act(() => joined[0]!.options.onConnectionChange(false));
    act(() => joined[0]!.options.onConnectionChange(true));
    await flush();
    expect(calls).toBe(2);
  });

  test('a native thread (pi: no kortix.transcript.v1 ext): v2, the page goes in the store, the stream switches to schema v2', async () => {
    const state = mount({ loader: async () => page() });
    await flush();
    expect(state.dialect).toBe('v2');
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(log.threads[0]!.messages.length);
    expect(joined.map((j) => j.options.schema)).toEqual(['v2']);
  });

  test('a native page replaces the v1 device copy with the v2 copy, and the saved native copy paints first', async () => {
    const data = new Map<string, string>();
    const store = createSavedCopyStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }, userId: 'u1' });
    setSavedCopyStore(store);
    // The v1 copy an SDK before the session-log major kept, at its own key.
    const v1Key = `kortix.saved-copy:u1:${PROJECT}/${SESSION}`;
    data.set(v1Key, JSON.stringify({ v: 1, user: 'u1', at: Date.now(), e: { available: true, source: 'mirror', messages: [{}] } }));
    mount({ loader: async () => page() });
    await flush();
    expect((await store.read(PROJECT, SESSION))!.messages).toHaveLength(log.threads[0]!.messages.length);
    expect(data.has(v1Key)).toBe(false);
    act(() => renderer?.unmount());
    renderer = null;
    mount({ loader: () => new Promise(() => {}) });
    await flush();
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(log.threads[0]!.messages.length);
  });

  test('a 404 without a code (a mirror the API has not converted yet) stays on the log, and is retried at the next turn end and on a stream reconnect', async () => {
    let calls = 0;
    let stored = false;
    const turn = (token: string) => ({ type: 'kortix.control.turn', cseq: 1, cepoch: 'c', at: 1, payload: { known: true, turns: [], last_ended: { turn_token: token } } });
    const state = mount({ loader: async () => { calls++; if (!stored) throw new Error('404'); return v1Page(); } });
    await flush();
    // Never v1: a current client reads no v1 transcript (P8.3).
    expect(state.dialect).toBe('missing');
    expect(calls).toBe(1);
    // It waits on the session stream without schema v2.
    expect(joined.map((j) => j.options.schema)).toEqual([undefined]);
    const watch = joined[0]!.options;
    act(() => watch.onControl(turn('t1')));
    act(() => watch.onControl(turn('t1')));
    await flush();
    expect(calls).toBe(1); // the first turn frame is the state at join, a repeat is not a turn end
    act(() => watch.onConnectionChange(true));
    act(() => watch.onConnectionChange(false));
    act(() => watch.onConnectionChange(true));
    await flush();
    expect(calls).toBe(2); // a reconnect retries
    stored = true;
    act(() => joined.at(-1)!.options.onControl(turn('t2')));
    await flush();
    expect(calls).toBe(3); // a turn end retries; this time the log is there
    expect(state.dialect).toBe('v2');
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeDefined();
    expect(joined.at(-1)!.options.schema).toBe('v2');
    expect(joined.filter((j) => j.options.schema !== 'v2').every((j) => j.closed)).toBe(true);
  });

  test('a 404 coded session_log_missing (a new session on an API that serves the log): stays on the log, and is retried at the next turn end', async () => {
    let calls = 0;
    let stored = false;
    const turn = (token: string) => ({ type: 'kortix.control.turn', cseq: 1, cepoch: 'c', at: 1, payload: { known: true, turns: [], last_ended: { turn_token: token } } });
    const missing = () => Object.assign(new Error('No session log for this session'), { status: 404, code: 'session_log_missing' });
    const state = mount({ loader: async () => { calls++; if (!stored) throw missing(); return v1Page(); } });
    await flush();
    // Not v1: no v1 saved copy is read. The log has nothing yet.
    expect(state.dialect).toBe('missing');
    expect(calls).toBe(1);
    expect(joined.map((j) => j.options.schema)).toEqual([undefined]);
    act(() => joined[0]!.options.onControl(turn('t1')));
    stored = true;
    act(() => joined.at(-1)!.options.onControl(turn('t2')));
    await flush();
    expect(calls).toBe(2);
    expect(state.dialect).toBe('v2');
    expect(joined.at(-1)!.options.schema).toBe('v2');
  });

  // One read endpoint: `GET …/log?live=1` answers the running box's page (`source: 'box'`) or,
  // when the box does not answer in time, the stored log (`source: 'store'`). The API decides.
  describe('one read endpoint: GET …/log?live=1 answers the box page or the stored log', () => {
    const missing = () => Object.assign(new Error('No session log for this session'), { status: 404, code: 'session_log_missing' });
    const asBox = (p: SessionLogPage): SessionLogPage => ({ ...p, source: 'box' });
    const asStore = (p: SessionLogPage): SessionLogPage => ({ ...p, source: 'store' });
    const lagging = (): SessionLogPage => ({ ...page(), messages: page().messages.slice(0, -4) });

    test('with a ready box the first read is the stored log, the next one is live, and every re-read is live', async () => {
      const queries: SessionLogPageQuery[] = [];
      mount({ boxReady: true, loader: async (_p, _s, query) => { queries.push(query); return query.live ? asBox(page()) : asStore(page()); } });
      await flush();
      expect(queries.map((q) => q.live === true)).toEqual([false, true]);
      act(() => latestStream().onRuntimeResync());
      await flush();
      expect(queries.map((q) => q.live === true)).toEqual([false, true, true]);
    });

    test('a page the box served answers for the tail: a reply the box no longer holds leaves', async () => {
      let box = page();
      mount({ boxReady: true, loader: async (_p, _s, query) => (query.live ? asBox(box) : asStore(page())) });
      await flush();
      expect(heldMessages()).toEqual(page().messages);
      box = { ...page(), messages: page().messages.slice(0, -1) };
      act(() => latestStream().onRuntimeResync());
      await flush();
      expect(heldMessages()).toEqual(page().messages.slice(0, -1));
    });

    test('the stored log answering a live read (the box did not answer) keeps every reply after its last seq', async () => {
      let boxUp = true;
      mount({ boxReady: true, loader: async (_p, _s, query) => (query.live && boxUp ? asBox(page()) : asStore(lagging())) });
      await flush();
      expect(heldMessages()).toEqual(page().messages);
      boxUp = false;
      act(() => latestStream().onRuntimeResync());
      await flush();
      act(() => latestStream().onControl(ended('first')));
      act(() => latestStream().onControl(ended('second')));
      await flush();
      await runTimers();
      expect(heldMessages()).toEqual(page().messages);
    });

    // An API from before `live` ignores the parameter and answers its stored page with no source.
    test('a page with no source is the stored log: the replies a saved copy holds after its last seq stay', async () => {
      const data = new Map<string, string>();
      const copies = createSavedCopyStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }, userId: 'u1' });
      await copies.write(PROJECT, SESSION, page());
      setSavedCopyStore(copies);
      mount({ loader: async () => lagging() });
      await flush();
      expect(heldMessages()).toEqual(page().messages);
    });

    // KRTX-4973: the person leaves a busy session and comes back. The saved copy is the page of the
    // last open; more than a page of messages came since. The view showed the saved copy, a hole,
    // then the newest page: every reply in the hole was gone until a hard refresh.
    test('a re-open after more than a page of messages: the newest page alone, older pages offered', async () => {
      const all = page().messages;
      const data = new Map<string, string>();
      const copies = createSavedCopyStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }, userId: 'u1' });
      await copies.write(PROJECT, SESSION, { ...page(), messages: all.slice(0, 4) });
      setSavedCopyStore(copies);
      const newest = (): SessionLogPage => ({ ...page(), messages: all.slice(10), has_more: true });
      mount({ boxReady: true, loader: async (_p, _s, query) => (query.live ? asBox(newest()) : asStore(newest())) });
      await flush();
      expect(heldMessages().map((m) => m.message_id)).toEqual(all.slice(10).map((m) => m.message_id));
      expect(useSyncStore.getState().sessionLogs[SESSION]!.older[log.threads[0]!.thread_id]).toBe(true);
    });

    test('a new session the API holds no log for: the box getting ready reads the page at once and turns v2', async () => {
      let boxUp = false;
      const state = { dialect: '', setBoxReady: (_: boolean) => {} };
      render(() => {
        const [boxReady, setBoxReady] = useState(false);
        state.setBoxReady = setBoxReady;
        state.dialect = useSessionLogSync(PROJECT, SESSION, {
          enabled: true,
          loader: async (_p, _s, query) => {
            if (query.live && boxUp) return asBox(page());
            throw missing();
          },
          boxReady,
          joinStream,
          schedule,
        });
        return null;
      });
      await flush();
      expect(state.dialect).toBe('missing');
      boxUp = true;
      act(() => state.setBoxReady(true));
      await flush();
      expect(state.dialect).toBe('v2');
      expect(heldMessages()).toEqual(page().messages);
      expect(latestStream().schema).toBe('v2');
    });

    test('overlapping re-read triggers share one live read', async () => {
      let liveReads = 0;
      let release = () => {};
      mount({
        boxReady: true,
        loader: async (_p, _s, query) => {
          if (!query.live) return asStore(page());
          liveReads++;
          return liveReads === 1 ? asBox(page()) : new Promise((resolve) => { release = () => resolve(asBox(page())); });
        },
      });
      await flush();
      expect(liveReads).toBe(1);
      act(() => latestStream().onRuntimeResync());
      act(() => latestStream().onRuntimeResync());
      act(() => latestStream().onConnectionChange(false));
      act(() => latestStream().onConnectionChange(true));
      await flush();
      expect(liveReads).toBe(2);
      release();
      await flush();
    });
    test('a live read with no page this client can read (an unknown record, the network) reads the stored log instead', async () => {
      let live: 'ok' | 'invalid' | 'error' = 'ok';
      const queries: SessionLogPageQuery[] = [];
      mount({
        boxReady: true,
        loader: async (_p, _s, query) => {
          queries.push(query);
          if (!query.live) return asStore(page());
          if (live === 'error') throw new Error('network');
          return live === 'invalid' ? { ...asBox(page()), messages: [{ seq: 'x' }] } : asBox(page());
        },
      });
      await flush();
      for (const failure of ['invalid', 'error'] as const) {
        live = failure;
        const before = queries.length;
        act(() => latestStream().onRuntimeResync());
        await flush();
        expect(queries.slice(before).map((q) => q.live === true)).toEqual([true, false]);
      }
      expect(heldMessages()).toEqual(page().messages);
    });

    test('the box getting ready while a live read is on the wire reads again once that read settles', async () => {
      let liveReads = 0;
      const first = deferredPage();
      const state = mount({
        boxReady: false,
        loader: async (_p, _s, query) => {
          if (!query.live) return asStore(page());
          liveReads++;
          return liveReads === 1 ? first.promise : asBox(page());
        },
      });
      await flush();
      act(() => latestStream().onRuntimeResync());
      await flush();
      expect(liveReads).toBe(1);
      act(() => state.setBoxReady(true));
      await flush();
      await act(async () => first.resolve(asStore(page())));
      await flush();
      expect(liveReads).toBe(2);
    });
  });

  describe('a box that serves its log (runtime.log.v1): the box page is the newest page', () => {
    const missing = () => Object.assign(new Error('No session log for this session'), { status: 404, code: 'session_log_missing' });
    /** The box's page: the API's, plus the reply it streams and a prompt waiting behind it. */
    const boxPage = () => {
      const p = page();
      const last = p.messages.at(-1)!;
      const streaming = { ...structuredClone(last), message_id: 'msg_box_streaming', role: 'assistant' as const, seq: last.seq + 1, status: 'streaming' as const, blocks: [] };
      const queued = { ...structuredClone(last), message_id: 'msg_box_queued', role: 'user' as const, seq: Number.MAX_SAFE_INTEGER, status: 'complete' as const, blocks: [{ type: 'text' as const, id: 'q0', text: 'waiting' }] };
      return { ...p, messages: [...p.messages, streaming, queued] };
    };
    const held = () => (useSyncStore.getState().sessionLogs[SESSION]?.messages[page().thread_id] ?? []).map((m) => m.message_id);

    test('an API page joins the snapshot stream while the box page is still pending', async () => {
      let release = () => {};
      mount({
        loader: async () => page(),
        livePage: () => new Promise((resolve) => { release = () => resolve(boxPage()); }),
      });
      await flush();
      expect(joined.at(-1)?.options.schema).toBe('v2');
      const message = { ...boxPage().messages.at(-2)!, blocks: [{ type: 'text' as const, id: 'head', text: 'Already streaming.' }] };
      act(() => joined.at(-1)!.options.onRuntimeEvent?.({ type: 'log.message', id: 'epoch:41', properties: { rev: 123455, message } }));
      expect(held()).toContain(message.message_id);
      release();
      await flush();
      expect(joined).toHaveLength(1);
    });

    test('a reload receives the streaming join put before a runtime consumer mounts', async () => {
      mount({ loader: async () => page() });
      await flush();
      const message = { ...boxPage().messages.at(-2)!, blocks: [{ type: 'text' as const, id: 'reload-head', text: 'The complete answer so far.' }] };
      act(() => joined.at(-1)!.options.onRuntimeEvent?.({
        type: 'log.message', id: 'epoch:42', properties: { rev: 123456, message },
      }));
      expect(held()).toContain('msg_box_streaming');
      const stored = useSyncStore.getState().sessionLogs[SESSION]!.messages[page().thread_id]!.find(m => m.message_id === 'msg_box_streaming');
      expect(stored?.blocks).toEqual(message.blocks);
      const delta = { type: 'log.block.delta', id: 'epoch:43', properties: { thread_id: page().thread_id, message_id: message.message_id, block_id: 'reload-head', delta: ' Still streaming.' } };
      act(() => {
        joined.at(-1)!.options.onRuntimeEvent(delta);
        // A full runtime consumer receives the same wire frame after mount.
        useSyncStore.getState().applySessionLogEvent(SESSION, delta);
      });
      const grown = useSyncStore.getState().sessionLogs[SESSION]!.messages[page().thread_id]!.find(m => m.message_id === message.message_id);
      expect(grown?.blocks).toEqual([{ ...message.blocks[0], text: 'The complete answer so far. Still streaming.' }]);
    });

    test('a new session the API holds no log for: the box page goes in the store and the stream switches to schema v2 at once', async () => {
      let boxReads = 0;
      const state = mount({ loader: async () => { throw missing(); }, livePage: async () => { boxReads++; return boxPage(); } });
      await flush();
      expect(boxReads).toBe(1);
      expect(state.dialect).toBe('v2');
      expect(held()).toContain('msg_box_streaming');
      expect(joined.at(-1)!.options.schema).toBe('v2');
    });

    test('the box page adds the streaming reply and the waiting prompt the API page lacks; a reconnect re-reads the box page, not the API', async () => {
      let apiReads = 0;
      let boxReads = 0;
      mount({ loader: async () => { apiReads++; return page(); }, livePage: async () => { boxReads++; return boxPage(); } });
      await flush();
      expect([apiReads, boxReads]).toEqual([1, 1]);
      expect(held().slice(-2)).toEqual(['msg_box_streaming', 'msg_box_queued']);
      const v2 = joined.at(-1)!;
      act(() => v2.options.onConnectionChange(true));
      act(() => v2.options.onConnectionChange(false));
      act(() => v2.options.onConnectionChange(true));
      await flush();
      expect([apiReads, boxReads]).toEqual([1, 2]);
    });

    test('a box read that fails changes nothing: the API page stays, and the stream stays on schema v2', async () => {
      mount({ loader: async () => page(), livePage: async () => { throw new Error('daemon 503'); } });
      await flush();
      expect(held()).toEqual(page().messages.map((m) => m.message_id));
      expect(joined.at(-1)!.options.schema).toBe('v2');
    });

    for (const signal of ['reconnect', 'resync', 'visible'] as const) {
      test(`KRTX-4973: ${signal} during a pre-gap box read queues one fresh read and restores the assistant`, async () => {
        const pending = deferredPage();
        let apiReads = 0;
        let boxReads = 0;
        let committed = false;
        mount({
          loader: async () => { apiReads++; return userPage(); },
          livePage: async () => {
            boxReads++;
            if (boxReads === 2) return pending.promise;
            return committed ? page() : userPage();
          },
        });
        await flush();
        expect([apiReads, boxReads]).toEqual([1, 1]);
        expect(heldMessages()).toEqual(userPage().messages);
        const stream = latestStream();
        act(() => stream.onConnectionChange(true));
        // This snapshot was taken before the gap; hold its response on the wire.
        act(() => stream.onRuntimeResync());
        await flush();
        expect(boxReads).toBe(2);
        committed = true;
        const notify = () => {
          if (signal === 'reconnect') {
            stream.onConnectionChange(false);
            stream.onConnectionChange(true);
          } else if (signal === 'resync') {
            stream.onRuntimeResync();
          } else {
            notifyHostSignal('visible');
          }
        };
        // Repeated invalidations must not start parallel reads or queue one per signal.
        act(() => { notify(); notify(); notify(); });
        await flush();
        expect([apiReads, boxReads]).toEqual([1, 2]);
        expect(heldMessages()).toEqual(userPage().messages);
        await act(async () => pending.resolve(userPage()));
        await flush();
        expect([apiReads, boxReads]).toEqual([1, 3]);
        expect(heldMessages()).toEqual(page().messages);
        // No turn-end, reload, or further signal is needed to recover the reply.
        await flush();
        await runTimers();
        expect([apiReads, boxReads]).toEqual([1, 3]);
        expect(heldMessages()).toEqual(page().messages);
      });
    }

    test('a read that never settles (its body stalled after the headers) gives up at its deadline, and the reply recovers without a refresh', async () => {
      let apiReads = 0;
      let boxReads = 0;
      let committed = false;
      mount({
        deadlines: true,
        loader: async () => { apiReads++; return committed ? page() : userPage(); },
        livePage: async () => {
          boxReads++;
          // The second box read hangs for good, and ignores its abort signal too.
          if (boxReads === 2) return new Promise<never>(() => {});
          return committed ? page() : userPage();
        },
      });
      await flush();
      expect([apiReads, boxReads]).toEqual([1, 1]);
      const stream = latestStream();
      act(() => stream.onRuntimeResync());
      await flush();
      expect(boxReads).toBe(2);
      // The reply commits while the read hangs, and its stream frames are lost.
      committed = true;
      act(() => {
        stream.onConnectionChange(false);
        stream.onConnectionChange(true);
        notifyHostSignal('visible');
      });
      await flush();
      expect(heldMessages()).toEqual(userPage().messages);
      // The deadline ends the hung read; the queued invalidation reads again.
      await runTimers();
      await flush();
      expect(heldMessages()).toEqual(page().messages);
    });

    test('KRTX-4973: invalidations during stored fallback after a failed live read queue one fresh live read', async () => {
      const fallback = deferredPage();
      let storedReads = 0;
      let liveReads = 0;
      mount({
        boxReady: true,
        loader: async (_project, _session, query) => {
          if (!query.live) {
            storedReads++;
            return storedReads === 1 ? userPage() : fallback.promise;
          }
          liveReads++;
          if (liveReads === 2) throw new Error('daemon 503');
          return { ...(liveReads === 1 ? userPage() : page()), source: 'box' };
        },
      });
      await flush();
      expect([storedReads, liveReads]).toEqual([1, 1]);
      expect(heldMessages()).toEqual(userPage().messages);
      const stream = latestStream();
      act(() => stream.onRuntimeResync());
      await flush();
      expect([storedReads, liveReads]).toEqual([2, 2]);
      // The failed live read is now awaiting its stale stored fallback.
      act(() => {
        stream.onConnectionChange(false);
        stream.onConnectionChange(true);
        stream.onRuntimeResync();
        stream.onRuntimeResync();
      });
      await flush();
      expect([storedReads, liveReads]).toEqual([2, 2]);
      expect(heldMessages()).toEqual(userPage().messages);
      await act(async () => fallback.resolve(userPage()));
      await flush();
      expect([storedReads, liveReads]).toEqual([2, 3]);
      expect(heldMessages()).toEqual(page().messages);
      await flush();
      await runTimers();
      expect([storedReads, liveReads]).toEqual([2, 3]);
      expect(heldMessages()).toEqual(page().messages);
    });

    test('overlapping reconnects share the pending read and coalesce one post-gap read', async () => {
      let boxReads = 0;
      let hang = false;
      let release: ((v: unknown) => void) | null = null;
      mount({
        loader: async () => page(),
        livePage: () => {
          boxReads++;
          if (!hang) return Promise.resolve(boxPage());
          return new Promise((resolve) => { release = () => resolve(null); });
        },
      });
      await flush();
      expect(boxReads).toBe(1);
      const v2 = joined.at(-1)!;
      // Two reconnect cycles fire while the first (hung) box read is still in flight.
      hang = true;
      act(() => v2.options.onConnectionChange(false));
      act(() => v2.options.onConnectionChange(true));
      act(() => v2.options.onConnectionChange(false));
      act(() => v2.options.onConnectionChange(true));
      await flush();
      expect(boxReads).toBe(2); // the second reload joined the in-flight read
      hang = false;
      await act(async () => release?.(undefined));
      await flush();
      expect(boxReads).toBe(3); // one fresh snapshot follows the pre-gap read
      // A later reconnect starts a new read.
      act(() => v2.options.onConnectionChange(false));
      act(() => v2.options.onConnectionChange(true));
      await flush();
      expect(boxReads).toBe(4);
    });

  });

  test('session_log_missing while a turn runs: the page is read again within seconds, one pending read at a time, not only at the turn end', async () => {
    // A new session's first prompt can run before this tab's runtime connection exists: that
    // connection is live-only, so the user message frame is gone, and pi journals mid-turn
    // every 5 s. Measured in the TUI: the first message showed only at the turn end.
    let calls = 0;
    let stored = false;
    const running = (token: string) => ({
      type: 'kortix.control.turn', cseq: 1, cepoch: 'c', at: 1,
      payload: { known: true, turns: [{ turn_token: token, state: 'active' }], last_ended: null },
    });
    const missing = () => Object.assign(new Error('No session log for this session'), { status: 404, code: 'session_log_missing' });
    const state = mount({ loader: async () => { calls++; if (!stored) throw missing(); return v1Page(); } });
    await flush();
    expect(state.dialect).toBe('missing');
    expect(timers.map((t) => t.ms)).toEqual([3_000]);
    // The state at join already holds the running turn: it adds no second pending read.
    act(() => joined[0]!.options.onControl(running('t1')));
    act(() => joined[0]!.options.onControl(running('t1')));
    expect(timers.map((t) => t.ms)).toEqual([3_000]);
    stored = true;
    await runTimers();
    expect(calls).toBe(2);
    expect(state.dialect).toBe('v2');
  });

  test('F-012: on v2, a turn end re-reads the newest page, so a reply whose live frames were lost converges without a reload', async () => {
    // A session started from workspace home switches to v2 after its reply started streaming: the
    // reply's streaming put went out before the v2 connection, so every delta after it was dropped
    // and the transcript stayed on "Thinking" until the page was read again. The turn end is when
    // the box (and then the API) holds the finished reply.
    let calls = 0;
    const turn = (token: string | null) => ({ type: 'kortix.control.turn', cseq: 1, cepoch: 'c', at: 1, payload: { known: true, turns: [], last_ended: token ? { turn_token: token } : null } });
    const finished = page().messages.findLast((m) => m.role === 'assistant')!;
    const reply = () => useSyncStore.getState().sessionLogs[SESSION]!.messages[page().thread_id]!.find((m) => m.message_id === finished.message_id)!;
    // The first page predates the reply; the page read at the turn end holds it finished.
    mount({ loader: async () => { calls++; const p = v1Page(); return calls === 1 ? { ...p, messages: p.messages.filter((m) => m.message_id !== finished.message_id) } : p; } });
    await flush();
    expect(calls).toBe(1);
    const v2 = joined.at(-1)!.options;
    expect(v2.schema).toBe('v2');
    // The stream put the reply as streaming, with partial text; its final put is lost.
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 5, message: { ...structuredClone(finished), status: 'streaming', completed_at: null, blocks: [{ type: 'text', id: 'b_partial', text: 'partial' }] } } }));
    expect(reply().status).toBe('streaming');
    // The state at join names the last turn that ended: nothing new, no read.
    act(() => v2.onControl(turn('t1')));
    act(() => v2.onControl(turn('t1')));
    await flush();
    expect(calls).toBe(1);
    expect(reply().status).toBe('streaming');
    // A turn ends: one read of the newest page, and the finished reply replaces the partial one.
    act(() => v2.onControl(turn('t2')));
    await flush();
    expect(calls).toBe(2);
    expect(reply()).toEqual(v1Page().messages.find((m) => m.message_id === finished.message_id)!);
    // Other control frames and a repeat of the same end read nothing.
    act(() => v2.onControl({ type: 'kortix.control.queue', cseq: 2, cepoch: 'c', at: 2, payload: {} }));
    act(() => v2.onControl(turn('t2')));
    await flush();
    expect(calls).toBe(2);
  });

  test('F-012: a turn end during a box read that started before it reads the box again after that read settles', async () => {
    // The read in flight answers a snapshot taken before the reply finished; sharing it would
    // leave the reply streaming when the final put was lost.
    const finished = page().messages.findLast((m) => m.role === 'assistant')!;
    const streamingCopy = { ...structuredClone(finished), status: 'streaming' as const, completed_at: null, blocks: [{ type: 'text' as const, id: 'b_partial', text: 'partial' }] };
    const reply = () => useSyncStore.getState().sessionLogs[SESSION]!.messages[page().thread_id]!.find((m) => m.message_id === finished.message_id)!;
    const turn = (token: string) => ({ type: 'kortix.control.turn', cseq: 1, cepoch: 'c', at: 1, payload: { known: true, turns: [], last_ended: { turn_token: token } } });
    let boxReads = 0;
    let releaseStale: (value: unknown) => void = () => {};
    // The pages before the turn end predate the reply.
    const before = () => ({ ...page(), messages: page().messages.filter((m) => m.message_id !== finished.message_id) });
    const livePage = () => {
      boxReads++;
      if (boxReads === 1) return Promise.resolve(before());
      if (boxReads === 2) return new Promise((resolve) => { releaseStale = resolve; });
      return Promise.resolve(page());
    };
    mount({ loader: async () => before(), livePage });
    await flush();
    const v2 = joined.at(-1)!.options;
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: 5, message: streamingCopy } }));
    expect(reply().status).toBe('streaming');
    act(() => v2.onControl(turn('t1')));
    // A resync starts a box read; the turn ends while it is on the wire.
    act(() => v2.onRuntimeResync());
    await flush();
    expect(boxReads).toBe(2);
    act(() => v2.onControl(turn('t2')));
    await flush();
    expect(boxReads).toBe(2);
    // The stale read answers the streaming copy; one fresh read follows and finishes the reply.
    await act(async () => releaseStale({ ...page(), messages: [...page().messages.filter((m) => m.message_id !== finished.message_id), streamingCopy] }));
    await flush();
    expect(boxReads).toBe(3);
    expect(reply()).toEqual(finished);
  });

  test('a kortix.resync on the v2 connection re-reads the page once, with no duplicate messages', async () => {
    let calls = 0;
    mount({ loader: async () => { calls++; return v1Page(); } });
    await flush();
    expect(calls).toBe(1);
    const v2 = joined.at(-1)!.options;
    expect(v2.schema).toBe('v2');
    act(() => v2.onRuntimeResync());
    await flush();
    expect(calls).toBe(2);
    await flush();
    expect(calls).toBe(2);
    const ids = useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]!.map((m) => m.message_id);
    expect(ids).toEqual(log.threads[0]!.messages.map((m) => m.message_id));
  });

  test('a reconnect and a turn end together while a retry is in flight start one request', async () => {
    let calls = 0;
    let release: (value: unknown) => void = () => {};
    const turn = (token: string) => ({ type: 'kortix.control.turn', cseq: 1, cepoch: 'c', at: 1, payload: { known: true, turns: [], last_ended: { turn_token: token } } });
    mount({
      loader: () => {
        calls++;
        if (calls === 1) return Promise.reject(new Error('404'));
        return new Promise((_, reject) => { release = () => reject(new Error('404')); });
      },
    });
    await flush();
    const watch = joined[0]!.options;
    act(() => watch.onControl(turn('t1')));
    act(() => watch.onConnectionChange(false));
    act(() => watch.onConnectionChange(true));
    act(() => watch.onControl(turn('t2')));
    await flush();
    expect(calls).toBe(2);
    await act(async () => release(undefined));
    await flush();
    expect(calls).toBe(2);
  });

  test('a 404 without a code, a failed read or an invalid page: missing (never v1), no session log, no schema v2', async () => {
    const bad = v1Page();
    (bad.messages[0] as Record<string, unknown>).seq = 'x';
    const failed = Object.assign(new Error('Internal Server Error'), { status: 500 });
    for (const loader of [async () => { throw new Error('404'); }, async () => { throw failed; }, async () => bad]) {
      const state = mount({ loader });
      await flush();
      expect(state.dialect).toBe('missing');
      expect(useSyncStore.getState().sessionLogs).toEqual({});
      expect(joined.some((j) => j.options.schema === 'v2')).toBe(false);
      act(() => renderer?.unmount());
      renderer = null;
    }
  });

  test('the device copy paints first, the API page replaces it and is saved, and the v1 copy is dropped', async () => {
    const data = new Map<string, string>();
    const store = createSavedCopyStore({ storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) }, userId: 'u1' });
    setSavedCopyStore(store);
    const saved = v1Page();
    saved.messages = saved.messages.slice(0, 3);
    await store.write(PROJECT, SESSION, saved);
    let release: (value: unknown) => void = () => {};
    mount({ loader: () => new Promise((resolve) => { release = resolve; }) });
    await flush();
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(3);
    await act(async () => release(v1Page()));
    await flush();
    expect(useSyncStore.getState().sessionLogs[SESSION]!.messages[log.threads[0]!.thread_id]).toHaveLength(log.threads[0]!.messages.length);
    expect((await store.read(PROJECT, SESSION))!.messages).toHaveLength(log.threads[0]!.messages.length);
  });

  test('v2 stays latched while a reconnect clears the capability list: no drop, no refetch', async () => {
    let calls = 0;
    const loader = async () => {
      calls++;
      return v1Page();
    };
    const dialects: string[] = [];
    render(() => {
      dialects.push(useSessionLogSync(PROJECT, SESSION, { enabled: true, loader, joinStream: joinStream as never }));
      return null;
    });
    await flush();
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeDefined();
    act(() => setRuntimeCapabilities(null));
    await flush();
    act(() => setRuntimeCapabilities(['session.log.v2']));
    await flush();
    expect(dialects.at(-1)).toBe('v2');
    expect(dialects.slice(dialects.indexOf('v2'))).not.toContain('v1');
    expect(calls).toBe(1);
    expect(joined).toHaveLength(1);
  });

  // The stored log needs no runtime: a stopped box (no health yet) and a daemon that does not
  // list session.log.v2 (the stream converts its frames) read v2 too.
  for (const [name, setup] of [
    ['the runtime does not list session.log.v2', () => setRuntimeCapabilities(['session.rewind'])],
    ['no runtime health answered yet', () => setRuntimeCapabilities(null)],
  ] as const) {
    test(`v2 when ${name}: the page is read and the stream switches to schema v2`, async () => {
      setup();
      const calls: unknown[] = [];
      const state = mount({ loader: async (...a: unknown[]) => { calls.push(a.slice(0, 3)); return v1Page(); } });
      await flush();
      expect(state.dialect).toBe('v2');
      expect(calls).toEqual([[PROJECT, SESSION, { limit: 40 }]]);
      expect(joined.map((j) => j.options.schema)).toEqual(['v2']);
    });
  }

  test('a tab that becomes visible again re-reads the first page', async () => {
    let calls = 0;
    mount({ loader: async () => { calls++; return v1Page(); } });
    await flush();
    expect(calls).toBe(1);
    act(() => notifyHostSignal('visible'));
    await flush();
    expect(calls).toBe(2);
  });

  // The flag no longer gates the log (the API deletes it): the open reads the page first.
  for (const [name, setup] of [
    ['the flag is off', () => { flag = false; }],
    ['the API serves no flag', () => { flag = undefined; }],
  ] as const) {
    test(`v2 when ${name}: the page is read first, and the project detail is not read`, async () => {
      setup();
      const calls: unknown[] = [];
      const state = mount({ loader: async (...a: unknown[]) => { calls.push(a.slice(0, 3)); return v1Page(); } });
      expect(state.dialect).toBe('v2');
      await flush();
      expect(state.dialect).toBe('v2');
      expect(calls).toEqual([[PROJECT, SESSION, { limit: 40 }]]);
      expect(detailCalls).toEqual([]);
      expect(joined.map((j) => j.options.schema)).toEqual(['v2']);
    });
  }

  test('v1 without a page loader, and the flag is not even read', async () => {
    const state = mount({ loader: null });
    await flush();
    expect(state.dialect).toBe('v1');
    expect(detailCalls).toEqual([]);
  });

  test('disabled: v1 and no request', async () => {
    const calls: unknown[] = [];
    const state = mount({ enabled: false, loader: async (...a: unknown[]) => { calls.push(a); return v1Page(); } });
    await flush();
    expect(state.dialect).toBe('v1');
    expect(calls).toEqual([]);
    expect(detailCalls).toEqual([]);
  });
});

describe('useSessionLogOlder: older pages of a thread from GET …/log?before_seq=', () => {
  const ROOT = log.threads[0]!.thread_id;
  const CHILD = log.threads[1]!.thread_id;
  const all = () => structuredClone(log.threads[0]!.messages);
  const newest = () => ({ ...page(), messages: all().slice(4), has_more: true });
  const ids = (thread = ROOT) => (useSyncStore.getState().sessionLogs[SESSION]?.messages[thread] ?? []).map((m) => m.message_id);
  function mountOlder(loader: (...a: unknown[]) => Promise<unknown>, threadId?: string) {
    const state = { value: null as unknown as ReturnType<typeof useSessionLogOlder> };
    render(() => {
      state.value = useSessionLogOlder({ projectId: PROJECT, sessionId: SESSION }, threadId, { loader: loader as never });
      return null;
    });
    return state;
  }

  test('nothing older without a page; the newest page says has_more; loadOlder reads before the first seq and fills the thread', async () => {
    const calls: unknown[] = [];
    const state = mountOlder(async (...a) => { calls.push(a.slice(0, 3)); return { ...page(), messages: all().slice(0, 4), has_more: false }; });
    expect(state.value.hasOlder).toBe(false);
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    expect(state.value.hasOlder).toBe(true);
    await act(async () => { await state.value.loadOlder(); });
    expect(calls).toEqual([[PROJECT, SESSION, { thread: ROOT, before_seq: all()[4]!.seq, limit: 100 }]]);
    expect(ids()).toEqual(all().map((m) => m.message_id));
    expect(state.value.hasOlder).toBe(false);
    expect(state.value.isLoadingOlder).toBe(false);
  });

  test('two callers at once (the scroll sentinel and the print drain) start one request', async () => {
    let calls = 0;
    let release: (value: unknown) => void = () => {};
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    const state = mountOlder(() => { calls++; return new Promise((resolve) => { release = resolve; }); });
    let first: Promise<void> | undefined;
    act(() => { first = state.value.loadOlder(); void state.value.loadOlder(); });
    expect(state.value.isLoadingOlder).toBe(true);
    await act(async () => { release({ ...page(), messages: all().slice(0, 4), has_more: false }); await first; });
    expect(calls).toBe(1);
    expect(state.value.isLoadingOlder).toBe(false);
  });

  test('a stale older page (an older generation) is a failed read: it neither fills the thread nor keeps offering the same cursor', async () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    const state = mountOlder(async () => ({ ...page(), generation: 0, messages: all().slice(0, 4), has_more: false }));
    await act(async () => { await state.value.loadOlder(); });
    expect(state.value.hasOlder).toBe(false);
    expect(ids()).toEqual(all().slice(4).map((m) => m.message_id));
  });

  test('a failed read stops offering older messages, so a drain loop ends', async () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    const state = mountOlder(async () => { throw new Error('500'); });
    await act(async () => { await state.value.loadOlder(); });
    expect(state.value.hasOlder).toBe(false);
    expect(ids()).toEqual(all().slice(4).map((m) => m.message_id));
  });

  test('a failed read says so, so a host can offer the same page again', async () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    let available = false;
    const state = mountOlder(async () => {
      if (!available) throw new Error('offline');
      return { ...page(), messages: all().slice(0, 4), has_more: false };
    });
    expect(state.value.olderFailed).toBe(false);
    await act(async () => { await state.value.loadOlder(); });
    expect(state.value.olderFailed).toBe(true);
    available = true;
    await act(async () => { await state.value.loadOlder(); });
    expect(state.value.olderFailed).toBe(false);
    expect(ids()).toEqual(all().map((m) => m.message_id));
  });

  test('trim keeps the newest messages and offers the others again', () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const state = mountOlder(async () => null);
    expect(state.value.hasOlder).toBe(false);
    act(() => state.value.trim(1));
    expect(ids().length).toBeLessThan(all().length);
    expect(ids().at(-1)).toBe(all().at(-1)!.message_id);
    expect(state.value.hasOlder).toBe(true);
  });

  test('foreground reopens older history after a transient pagination failure', async () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    let available = false;
    const state = mountOlder(async () => {
      if (!available) throw new Error('temporary outage');
      return { ...page(), messages: all().slice(0, 4), has_more: false };
    });
    await act(async () => { await state.value.loadOlder(); });
    expect(state.value.hasOlder).toBe(false);
    available = true;
    act(() => notifyHostSignal('visible'));
    expect(state.value.hasOlder).toBe(true);
    await act(async () => { await state.value.loadOlder(); });
    expect(ids()).toEqual(all().map((message) => message.message_id));
  });

  test('a child thread pages by its own thread id', async () => {
    const childMessages = structuredClone(log.threads[1]!.messages);
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, newest()));
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, { ...page(), thread_id: CHILD, messages: childMessages.slice(1), has_more: true }));
    const calls: unknown[] = [];
    const state = mountOlder(async (...a) => { calls.push(a[2]); return { ...page(), thread_id: CHILD, messages: childMessages.slice(0, 1), has_more: false }; }, CHILD);
    expect(state.value.hasOlder).toBe(true);
    await act(async () => { await state.value.loadOlder(); });
    expect(calls).toEqual([{ thread: CHILD, before_seq: childMessages[1]!.seq, limit: 100 }]);
    expect(ids(CHILD)).toEqual(childMessages.map((m) => m.message_id));
  });
});

describe('useSessionLogThread on v2: a sub-agent thread loads its first page', () => {
  const CHILD = log.threads[1]!.thread_id;
  const childPage = () => ({ ...page(), thread_id: CHILD, messages: structuredClone(log.threads[1]!.messages), has_more: false });
  let calls: unknown[] = [];
  beforeEach(() => {
    calls = [];
    setSessionLogThreadLoader(async (...a: unknown[]) => { calls.push(a.slice(0, 3)); return childPage(); });
  });
  afterEach(() => setSessionLogThreadLoader(undefined));

  test('a child thread the log names but has not read: one request, then its messages', async () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const seen: Array<ReturnType<typeof useSessionLogThread>> = [];
    render(() => {
      const session = { projectId: PROJECT, sessionId: SESSION };
      seen.push(useSessionLogThread(session, CHILD));
      useSessionLogThread(session, CHILD);
      return null;
    });
    await flush();
    expect(calls).toEqual([[PROJECT, SESSION, { thread: CHILD, limit: 40, live: true }]]);
    expect(seen.at(-1)!.messages.map((m) => m.message_id)).toEqual(log.threads[1]!.messages.map((m) => m.message_id));
  });

  test('a failed read (the journal has not posted the thread yet) retries when the thread\'s next message arrives, at most every 5 s', async () => {
    let fail = true;
    setSessionLogThreadLoader(async (...a: unknown[]) => { calls.push(a.slice(0, 3)); if (fail) throw new Error('404'); return childPage(); });
    const t0 = Date.parse('2026-10-19T12:00:00Z');
    setSystemTime(t0);
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    const put = (i: number) => act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.message', properties: { rev: i, message: { ...log.threads[1]!.messages[0]!, message_id: `msg_zlive${i}`, seq: 900 + i } } }));
    let seen: ReturnType<typeof useSessionLogThread> = null;
    render(() => {
      seen = useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, CHILD);
      return null;
    });
    await flush();
    expect(calls).toHaveLength(1);
    put(1);
    await flush();
    expect(calls).toHaveLength(1); // inside 5 s of the failed read
    fail = false;
    setSystemTime(t0 + 6_000);
    put(2);
    await flush();
    expect(calls).toHaveLength(2);
    expect(seen!.messages.map((m) => m.message_id)).toEqual([...log.threads[1]!.messages.map((m) => m.message_id), 'msg_zlive1', 'msg_zlive2']);
    setSystemTime();
  });

  test('no request on v1 (no log), for the root thread, or for a thread already read', async () => {
    render(() => {
      useSessionLogThread({ projectId: PROJECT, sessionId: SESSION }, CHILD);
      return null;
    });
    await flush();
    expect(calls).toEqual([]);
    act(() => renderer?.unmount());
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, childPage()));
    render(() => {
      const session = { projectId: PROJECT, sessionId: SESSION };
      useSessionLogThread(session);
      useSessionLogThread(session, log.threads[0]!.thread_id);
      useSessionLogThread(session, CHILD);
      return null;
    });
    await flush();
    expect(calls).toEqual([]);
  });
});

describe('useSessionLogRecord', () => {
  const source = { projectId: PROJECT, sessionId: SESSION, runtimeSessionId: null };
  const put = (n: number) => {
    const m = structuredClone(log.threads[0]!.messages.at(-1)!);
    return { type: 'log.message', properties: { rev: 1_000 + n, message: { ...m, message_id: `msg_put_${n}`, seq: 900 + n } } };
  };

  test('null without a v2 log; the session record (grade, harness, ext) with one', () => {
    const seen: Array<ReturnType<typeof useSessionLogRecord>> = [];
    render(() => {
      seen.push(useSessionLogRecord(source));
      return null;
    });
    expect(seen.at(-1)).toBeNull();
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    expect(seen.at(-1)).toMatchObject({ restore_grade: log.restore_grade, harness: log.harness });
  });

  test('message puts and deltas re-render no consumer; a session patch does', () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, page()));
    let renders = 0;
    render(() => {
      renders++;
      useSessionLogRecord(source);
      return null;
    });
    const before = renders;
    act(() => {
      for (let n = 0; n < 20; n++) useSyncStore.getState().applySessionLogEvent(SESSION, put(n));
    });
    expect(renders).toBe(before);
    act(() => useSyncStore.getState().applySessionLogEvent(SESSION, { type: 'log.state', properties: { generation: 2, session: { restore_grade: 'partial' } } }));
    expect(renders).toBe(before + 1);
  });
});
