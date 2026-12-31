import { afterEach, describe, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import type { SessionAsk } from '../core/rest/projects-client';
import { qk } from './query-keys';
import { asksAfterDecision, sessionNeedsYou, useSessionAsks } from './use-session-asks';

const ask = (id: string, session: string, surface: string, askedAt = '2026-11-04T10:00:00Z'): SessionAsk => ({
  id,
  kind: 'permission',
  session_id: session,
  surface_session_id: surface,
  session_title: null,
  request_id: `req-${id}`,
  title: 'bash: ls',
  asked_at: askedAt,
  expires_at: null,
});

describe('sessionNeedsYou', () => {
  const asks = [ask('permission:1', 'worker', 'root'), ask('question:2', 'root', 'root'), ask('permission:3', 'other', 'other')];

  test("a session needs you for its own asks and its hidden workers' asks, oldest first", () => {
    const later = ask('question:4', 'root', 'root', '2026-11-04T09:00:00Z');
    expect(sessionNeedsYou([...asks, later], 'root')).toEqual({ needsYou: true, asks: [later, asks[0]!, asks[1]!] });
  });

  test('a worker session itself shows its asks too, and a quiet session needs nothing', () => {
    expect(sessionNeedsYou(asks, 'worker').asks.map((a) => a.id)).toEqual(['permission:1']);
    expect(sessionNeedsYou(asks, 'quiet')).toEqual({ needsYou: false, asks: [] });
    expect(sessionNeedsYou(undefined, 'root')).toEqual({ needsYou: false, asks: [] });
  });
});

describe('asksAfterDecision', () => {
  test('drops the decided ask at once, so the next card shows before the refetch', () => {
    const list = { asks: [ask('a:1', 's', 's'), ask('a:2', 's', 's')], total: 2 };
    expect(asksAfterDecision(list, 'a:1')).toEqual({ asks: [list.asks[1]!], total: 1 });
    expect(asksAfterDecision(undefined, 'a:1')).toBeUndefined();
  });

  test('keeps a quorum question a single pick only votes on: it stays open until the quorum is met', () => {
    const vote: SessionAsk = {
      ...ask('question:q', 's', 's'),
      kind: 'question',
      question: { questions: [{ question: 'Ship Friday?', header: 'Ship', options: [{ label: 'Yes' }, { label: 'No' }], quorum: 2 }] },
    };
    const list = { asks: [vote], total: 1 };
    expect(asksAfterDecision(list, 'question:q', { answers: [['Yes']] })).toEqual(list);
    expect(asksAfterDecision(list, 'question:q', { dismiss: true })).toEqual({ asks: [], total: 0 });
  });
});

describe('qk.project.asks', () => {
  test('nests under the project scope so a project invalidation reaches it', () => {
    const scope = qk.project.scope('P1');
    expect(qk.project.asks('P1').slice(0, scope.length)).toEqual([...scope]);
  });
});

describe('useSessionAsks polling', () => {
  const originalFetch = globalThis.fetch;
  let renderer: ReactTestRenderer | null = null;
  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = null;
    jest.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  test('poll: false pauses the 30 s interval while keeping cached asks intact', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    notifyManager.setScheduler((callback) => queueMicrotask(callback));
    environmentManager.setIsServer(() => false);
    jest.useFakeTimers();
    let fetches = 0;
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    globalThis.fetch = (async () => {
      fetches += 1;
      return Response.json({ asks: [ask('permission:1', 's1', 's1')], total: 1 });
    }) as unknown as typeof fetch;

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let seen: ReturnType<typeof useSessionAsks> | undefined;
    function Probe({ poll }: { poll: boolean }) {
      seen = useSessionAsks('P1', { poll });
      return null;
    }

    await act(async () => {
      renderer = create(React.createElement(QueryClientProvider, { client }, React.createElement(Probe, { poll: true })));
    });
    for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
    expect(fetches).toBe(1);
    expect(seen?.data?.asks).toHaveLength(1);

    await act(async () => {
      jest.advanceTimersByTime(31_000);
    });
    for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
    expect(fetches).toBe(2);

    await act(async () => {
      renderer!.update(React.createElement(QueryClientProvider, { client }, React.createElement(Probe, { poll: false })));
    });
    expect(seen?.data?.asks).toHaveLength(1);
    await act(async () => {
      jest.advanceTimersByTime(31_000);
    });
    for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); });
    expect(fetches).toBe(2);
    expect(seen?.data?.asks).toHaveLength(1);
  });
});
