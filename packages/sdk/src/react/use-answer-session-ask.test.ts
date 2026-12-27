import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import type { SessionAsk, SessionAsksResponse } from '../core/rest/projects-client';
import { qk } from './query-keys';
import { useAnswerSessionAsk } from './use-session-asks';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PROJECT = 'synthetic-project';
const originalFetch = globalThis.fetch;
let root: ReactTestRenderer | undefined;
let answer: ReturnType<typeof useAnswerSessionAsk> | undefined;
let release: (() => void) | undefined;

const ask = (id: string): SessionAsk => ({
  id,
  kind: 'question',
  session_id: 'synthetic-session',
  surface_session_id: 'synthetic-session',
  session_title: null,
  request_id: `req-${id}`,
  title: 'Which one?',
  asked_at: '2026-11-30T10:00:00Z',
  expires_at: null,
});

function Probe() {
  answer = useAnswerSessionAsk(PROJECT);
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  answer = undefined;
  release = undefined;
  globalThis.fetch = originalFetch;
});

/** The answer route refuses (403); the list read waits until `release`, so the cache shows what the mutation left. */
function mockRefusal() {
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token', onToast: () => {} });
  const listRead = new Promise<void>((resolve) => { release = resolve; });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === 'POST') {
      return Response.json({ error: 'Only the session owner can answer this', code: 'ASK_SESSION_NOT_VISIBLE' }, { status: 403 });
    }
    await listRead;
    return Response.json({ asks: [ask('question:1'), ask('question:2')], total: 2 });
  }, { preconnect: () => {} }) as typeof fetch;
}

test('a refused answer puts the ask back in the list: the card never vanishes on a refusal', async () => {
  mockRefusal();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const before: SessionAsksResponse = { asks: [ask('question:1'), ask('question:2')], total: 2 };
  client.setQueryData(qk.project.asks(PROJECT), before);
  client.setQueryData(qk.project.needsYou(PROJECT, 'ops'), { items: [] });
  act(() => { root = create(createElement(QueryClientProvider, { client }, createElement(Probe))); });

  let error: unknown;
  await act(async () => {
    error = await answer!.mutateAsync({ askId: 'question:1', answer: { answers: [['Yes']] } }).catch((err: unknown) => err);
  });

  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('Only the session owner can answer this');
  // The refetch has not landed yet: the cache still shows the refused ask.
  expect(client.getQueryData<SessionAsksResponse>(qk.project.asks(PROJECT))?.asks.map((a) => a.id)).toEqual(['question:1', 'question:2']);
  expect(client.getQueryState(qk.project.needsYou(PROJECT, 'ops'))?.isInvalidated).toBe(true);
  release?.();
});
