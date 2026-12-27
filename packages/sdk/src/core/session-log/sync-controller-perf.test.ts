import { afterEach, describe, expect, test } from 'bun:test';
import { useSyncStore } from '../../browser/stores/sync-store';
import type { SessionControlStreamOptions } from '../session/control-stream';
import type { SavedCopyStore } from '../session-sync/saved-copy-store';
import type { SessionLogPage } from './source';
import type { SessionLogEventInput } from './store';
import { startSessionLogSync } from './sync-controller';

const V = { schema: 'kortix.session/2' as const, v: 1 };
const PROJECT = 'proj_perf';
const SESSION = 'kses_perf_ctrl';
const THREAD = 'thr_perf_ctrl';

function makePage(): SessionLogPage {
  return {
    session: { ...V, session_id: SESSION, title: 'Sync perf' } as never,
    generation: 1,
    threads: [
      {
        ...V,
        thread_id: THREAD,
        parent_thread_id: null,
        spawned_by: null,
        agent: null,
        title: null,
        created_at: '2026-12-01T10:00:00.000Z',
      } as never,
    ],
    thread_id: THREAD,
    messages: [
      {
        ...V,
        message_id: 'msg_1',
        thread_id: THREAD,
        seq: 1,
        role: 'assistant',
        kind: 'turn',
        status: 'streaming',
        in_context: true,
        model: null,
        usage: null,
        finish: null,
        error: null,
        created_at: '2026-12-01T10:00:01.000Z',
        completed_at: null,
        producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
        blocks: [{ id: 'blk_1', type: 'text', text: 'Start' }],
      } as never,
    ],
    has_more: false,
  };
}

afterEach(() => {
  useSyncStore.getState().dropSessionLog(SESSION);
});

describe('session-log sync performance', () => {
  test('applySessionLogEvent merges sessionActivityAt into a single sync store notification', () => {
    useSyncStore.getState().applySessionLogPage(SESSION, makePage());
    let notifications = 0;
    const unsub = useSyncStore.subscribe(() => {
      notifications += 1;
    });
    try {
      useSyncStore.getState().applySessionLogEvent(SESSION, {
        type: 'log.block.delta',
        id: 'evt_single_set_1',
        properties: { thread_id: THREAD, message_id: 'msg_1', block_id: 'blk_1', delta: ' world' },
      });
      expect(notifications).toBe(1);
    } finally {
      unsub();
    }
  });

  test('startSessionLogSync coalesces rapid log.block.delta bursts and preserves full text', async () => {
    const applied: SessionLogEventInput[] = [];
    const baseStore = useSyncStore.getState();
    const wrappedStore = () => ({
      ...useSyncStore.getState(),
      applySessionLogEvent: (sid: string, ev: SessionLogEventInput) => {
        applied.push(ev);
        baseStore.applySessionLogEvent(sid, ev);
      },
    });
    let onRuntimeEvent: ((ev: SessionLogEventInput) => void) | undefined;
    const timers: Array<() => void> = [];
    const sync = startSessionLogSync({
      projectId: PROJECT,
      sessionId: SESSION,
      loader: async () => makePage(),
      store: wrappedStore,
      copies: null,
      joinStream: (opts: SessionControlStreamOptions) => {
        onRuntimeEvent = opts.onRuntimeEvent as (ev: SessionLogEventInput) => void;
        return { close: () => {} };
      },
      schedule: (run) => {
        timers.push(run);
        return () => {};
      },
      onTabVisible: () => () => {},
      boxReady: () => false,
      onRead: () => {},
      setMissing: () => {},
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(onRuntimeEvent).toBeDefined();

    for (let i = 0; i < 20; i++) {
      onRuntimeEvent!({
        type: 'log.block.delta',
        id: `evt_burst_${i}`,
        properties: { thread_id: THREAD, message_id: 'msg_1', block_id: 'blk_1', delta: `t${i}` },
      });
    }

    // Leading edge applies immediately (1 call), remaining 19 coalesce into 1 scheduled flush.
    expect(applied.length).toBeLessThanOrEqual(2);
    for (const run of timers.splice(0)) run();
    expect(applied.length).toBeLessThanOrEqual(2);

    const text = (
      useSyncStore.getState().sessionLogs[SESSION]?.messages[THREAD]?.[0]?.blocks[0] as {
        text: string;
      }
    )?.text;
    expect(text).toBe('Start' + Array.from({ length: 20 }, (_, i) => `t${i}`).join(''));
    sync.dispose();
  });

  test('remounting a recently visited session restores its stored page synchronously from hot RAM cache', async () => {
    let asyncReads = 0;
    const copies: SavedCopyStore = {
      keyFor: (p, s) => `${p}/${s}`,
      read: async () => {
        asyncReads += 1;
        return null;
      },
      write: async () => {},
      remove: async () => {},
      clear: async () => {},
    };

    const sync1 = startSessionLogSync({
      projectId: PROJECT,
      sessionId: SESSION,
      loader: async () => makePage(),
      store: useSyncStore.getState,
      copies,
      joinStream: () => ({ close: () => {} }),
      schedule: () => () => {},
      onTabVisible: () => () => {},
      boxReady: () => false,
      onRead: () => {},
      setMissing: () => {},
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeDefined();
    sync1.dispose();
    expect(useSyncStore.getState().sessionLogs[SESSION]).toBeUndefined();

    // Second mount: even while loader & async IDB have not resolved, the hot cache restores synchronously!
    const sync2 = startSessionLogSync({
      projectId: PROJECT,
      sessionId: SESSION,
      loader: () => new Promise(() => {}),
      store: useSyncStore.getState,
      copies,
      joinStream: () => ({ close: () => {} }),
      schedule: () => () => {},
      onTabVisible: () => () => {},
      boxReady: () => false,
      onRead: () => {},
      setMissing: () => {},
    });
    expect(useSyncStore.getState().sessionLogs[SESSION]?.messages[THREAD]?.length).toBe(1);
    expect(asyncReads).toBe(1); // did not need a second async IDB read
    sync2.dispose();
  });
});
