import { expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSyncStore } from '../browser/stores/sync-store';
import { qk } from './query-keys';
import { useSessionWorking } from './use-session-working';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/** The state each render of a freshly mounted `useSessionWorking` answers, first render first. */
async function statesOnOpen(input: { activityAt: number; idleAt: number; origin?: 'wire' | 'local'; readAt?: number }): Promise<string[]> {
  globalThis.fetch = mock(async () => Response.json({ turns: [] })) as unknown as typeof fetch;
  const now = Date.now();
  useSyncStore.setState({
    sessionActivityAt: { ses_runtime: now - input.activityAt },
    sessionStatus: { ses_runtime: { type: 'idle' } },
    sessionStatusOrigin: { ses_runtime: input.origin ?? 'wire' },
    sessionStatusAt: { ses_runtime: now - input.idleAt },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(qk.project.sessionTurn('p1', 's1'), { turns: [], atMs: now - (input.readAt ?? input.activityAt) });
  const states: string[] = [];
  function Probe() {
    states.push(useSessionWorking('p1', 's1', { runtimeSessionId: 'ses_runtime' }).state);
    return null;
  }
  let root: ReturnType<typeof create>;
  await act(async () => {
    root = create(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
  });
  await act(async () => root!.unmount());
  client.clear();
  useSyncStore.getState().reset();
  return states;
}

// KRTX-6060: the idle frame reached the projection one render after the output it ended, so a
// finished session opened as working: Stop and a "Thinking" row flashed under its last answer.
test('a session that just finished opens idle on its first render', async () => {
  const states = await statesOnOpen({ activityAt: 5_000, idleAt: 4_000 });
  expect(new Set(states)).toEqual(new Set(['idle']));
});

test('a finished session whose end only the server reported opens idle on its first render', async () => {
  const states = await statesOnOpen({ activityAt: 5_000, idleAt: 3_000, origin: 'local', readAt: 4_000 });
  expect(new Set(states)).toEqual(new Set(['idle']));
});

test('a session whose output postdates its last idle frame opens working on its first render', async () => {
  const states = await statesOnOpen({ activityAt: 1_000, idleAt: 4_000 });
  expect(states[0]).toBe('working');
});
