import { afterEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSyncStore } from '../../browser/stores/sync-store';
import type { SessionLogPage } from '../../core/session-log/source';
import { useRuntimeSession, useRuntimeSessions } from './sessions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const V = { schema: 'kortix.session/2' as const, v: 1 };
const SESSION = 'kses_perf_iso';
const THREAD = 'thr_perf_iso';

function makePage(): SessionLogPage {
  return {
    session: { ...V, session_id: SESSION, title: 'Perf test' } as never,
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
        blocks: [{ id: 'blk_1', type: 'text', text: 'Hello' }],
      } as never,
    ],
    has_more: false,
  };
}

let root: ReactTestRenderer | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  useSyncStore.getState().dropSessionLog(SESSION);
});

describe('useRuntimeSessions / useRuntimeSession streaming isolation', () => {
  test('log.block.delta tokens do not re-render useRuntimeSessions or useRuntimeSession', () => {
    act(() => useSyncStore.getState().applySessionLogPage(SESSION, makePage()));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let listRenders = 0;
    let oneRenders = 0;
    let disabledRenders = 0;

    function ListProbe() {
      listRenders += 1;
      useRuntimeSessions(true);
      return null;
    }
    function OneProbe() {
      oneRenders += 1;
      useRuntimeSession(THREAD);
      return null;
    }
    function DisabledProbe() {
      disabledRenders += 1;
      useRuntimeSessions(false);
      return null;
    }

    act(() => {
      root = create(
        React.createElement(
          QueryClientProvider,
          { client: qc },
          React.createElement(ListProbe),
          React.createElement(OneProbe),
          React.createElement(DisabledProbe),
        ),
      );
    });

    const listBefore = listRenders;
    const oneBefore = oneRenders;
    const disabledBefore = disabledRenders;

    act(() => {
      for (let i = 0; i < 20; i++) {
        useSyncStore.getState().applySessionLogEvent(SESSION, {
          type: 'log.block.delta',
          id: `evt_iso_${i}`,
          properties: {
            thread_id: THREAD,
            message_id: 'msg_1',
            block_id: 'blk_1',
            delta: ` tok${i}`,
          },
        });
      }
    });

    expect(listRenders).toBe(listBefore);
    expect(oneRenders).toBe(oneBefore);
    expect(disabledRenders).toBe(disabledBefore);
  });
});
