import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { configureKortix } from '../core/http/config';
import type { SessionMemoryUsage } from '../core/rest/projects-client/memory';
import { useSessionMemoryUsage } from './use-project-memory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: ReactTestRenderer | undefined;
let seen: SessionMemoryUsage | undefined;

function Probe({ enabled }: { enabled: boolean }) {
  seen = useSessionMemoryUsage('synthetic-workspace', 'synthetic-session', { enabled }).data;
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  seen = undefined;
  globalThis.fetch = originalFetch;
});

test('v2 Used memory refreshes when the next turn finishes even if the first response contained no visible pages', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first: SessionMemoryUsage = { mode: 'reads', loaded_at: '2026-12-22T00:00:00.000Z', layers: [] };
  const second: SessionMemoryUsage = { ...first, layers: [{ layer_key: 'company', name: 'Wiki', scope: 'company',
    store: { kind: 'workspace', agent: null }, pages: [{ page_id: 'p', name: 'lesson', type: 'note', title: 'Lesson' }] }] };
  let response = first;
  let requests = 0;
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async () => {
    requests++;
    return Response.json(response);
  }, { preconnect: () => {} });
  const tree = (enabled: boolean) => createElement(QueryClientProvider, { client }, createElement(Probe, { enabled }));
  const until = async (condition: () => boolean) => {
    for (let n = 0; n < 20 && !condition(); n++) await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  act(() => { root = create(tree(true)); });
  await until(() => seen?.loaded_at === first.loaded_at);
  expect(seen).toEqual(first);
  act(() => root?.update(tree(false)));
  response = second;
  act(() => root?.update(tree(true)));
  await until(() => requests === 2 && seen?.layers.length === 1);
  expect(requests).toBe(2);
  expect(seen).toEqual(second);
});
