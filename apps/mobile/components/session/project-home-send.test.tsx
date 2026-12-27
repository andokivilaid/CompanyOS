import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '@kortix/sdk';
import type { useProjectHomeSend } from './use-project-home-send';

const errors: string[] = [];
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: (text: string) => errors.push(text) }) }));
mock.module('@/lib/notifications/registration', () => ({ requestPushPermissionOnce: async () => {} }));
mock.module('@/lib/logger', () => ({ log: { error() {} } }));
const FIRST_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_ID = '22222222-2222-4222-8222-222222222222';
let mintedIds: string[] = [];
mock.module('expo-crypto', () => ({ randomUUID: () => mintedIds.shift() ?? FIRST_ID }));
const { useProjectHomeSend: useSend } = await import('./use-project-home-send');

type Connection = Parameters<typeof useProjectHomeSend>[1];
type Input = Parameters<ReturnType<typeof useProjectHomeSend>['handleDashboardSend']>[0];
const prompt: Input = { text: 'Synthetic first message', files: [], fileParts: [], model: null, picks: null, agent: null };
let result: ReturnType<typeof useProjectHomeSend> | undefined;
let tree: ReactTestRenderer | undefined;
let client: QueryClient;
let refuse = false;
const requests: Array<{ url: string; method: string; body: unknown }> = [];
const moves: Array<string | null> = [];
const originalFetch = globalThis.fetch;
const connect: Connection = {
  refreshSessionLists() {},
  firstPromptRef: { current: {} },
  navigateToSession: (id) => moves.push(id),
  setConnectError() {},
  erroredSessionRef: { current: null },
  freshSessionIdRef: { current: null },
  setConnectingProjectSessionId: (id) => {
    if (typeof id !== 'function') moves.push(id);
  },
  showUpgradeForError: () => false,
};
function Host() {
  const value = useSend('project-synthetic', connect);
  React.useEffect(() => { result = value; }, [value]);
  return null;
}
async function submit(input = prompt) {
  let accepted: boolean | undefined;
  await act(async () => { accepted = await result?.handleDashboardSend(input); });
  return accepted;
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  requests.length = 0;
  moves.length = 0;
  errors.length = 0;
  refuse = false;
  mintedIds = [];
  connect.firstPromptRef.current = {};
  connect.freshSessionIdRef.current = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
    if (refuse) return Response.json({ error: 'First submission refused', code: 'invalid_request' }, { status: 400 });
    return Response.json({ session_id: '11111111-1111-4111-8111-111111111111', project_id: 'project-synthetic', status: 'pending' });
  }, { preconnect: originalFetch.preconnect });
  await act(async () => { tree = create(<QueryClientProvider client={client}><Host /></QueryClientProvider>); });
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  result = undefined;
  client.clear();
  globalThis.fetch = originalFetch;
});

test('a successful first send posts once and opens the created session with the first-message seed', async () => {
  expect(await submit()).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ method: 'POST', body: { initial_prompt: prompt.text, session_id: '11111111-1111-4111-8111-111111111111' } });
  expect(requests[0]?.url).toMatch(/\/(projects|workspaces)\/project-synthetic\/sessions$/);
  expect(moves).toEqual([null, '11111111-1111-4111-8111-111111111111']);
  expect(connect.firstPromptRef.current).toEqual({ '11111111-1111-4111-8111-111111111111': { text: prompt.text, files: [] } });
  expect(errors).toEqual([]);
});

test('a refused first send leaves the draft with the caller; retry opens one conversation', async () => {
  refuse = true;
  expect(await submit()).toBe(false);
  expect(prompt.text).toBe('Synthetic first message');
  expect(moves).toEqual([]);
  expect(connect.firstPromptRef.current).toEqual({});
  expect(errors).toHaveLength(1);
  refuse = false;
  expect(await submit()).toBe(true);
  expect(requests).toHaveLength(2);
  expect(moves).toEqual([null, '11111111-1111-4111-8111-111111111111']);
});

test('two first sends before React renders create only one conversation', async () => {
  let accepted: Array<boolean | undefined> = [];
  await act(async () => {
    accepted = await Promise.all([result?.handleDashboardSend(prompt), result?.handleDashboardSend(prompt)]);
  });
  expect(accepted).toEqual([true, false]);
  expect(requests).toHaveLength(1);
  expect(moves).toEqual([null, '11111111-1111-4111-8111-111111111111']);
});

test('whitespace with no attachments creates no conversation or navigation', async () => {
  expect(await submit({ ...prompt, text: '   ' })).toBe(false);
  expect(requests).toEqual([]);
  expect(moves).toEqual([]);
});

/**
 * A server that keeps what it created: a repeated id answers 409, a deleted
 * session reads as 404 and keeps its id. `dropAnswers` creates still commit,
 * then the connection drops before the answer arrives.
 */
function serveSessions({ dropAnswers }: { dropAnswers: number }) {
  const sessions = new Map<string, { prompt: unknown; deleted: boolean }>();
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'POST') {
      const id = url.split('/').at(-1) ?? '';
      const row = sessions.get(id);
      if (!row || row.deleted) return Response.json({ error: 'Session not found' }, { status: 404 });
      return Response.json({ session_id: id, project_id: 'project-synthetic', status: 'pending' });
    }
    const body = JSON.parse(String(init?.body));
    if (sessions.has(body.session_id)) {
      return Response.json({ error: 'A session with this id already exists', code: 'session_already_exists' }, { status: 409 });
    }
    sessions.set(body.session_id, { prompt: body.initial_prompt, deleted: false });
    if (dropAnswers > 0) {
      dropAnswers -= 1;
      throw new TypeError('Network request failed');
    }
    return Response.json({ session_id: body.session_id, project_id: 'project-synthetic', status: 'pending' });
  }, { preconnect: originalFetch.preconnect });
  return sessions;
}

test('a create whose answer is lost, then sent again, leaves one session and opens it', async () => {
  const sessions = serveSessions({ dropAnswers: 1 });
  mintedIds = [FIRST_ID, SECOND_ID];
  const lost = { ...prompt, text: 'Lost answer' };
  expect(await submit(lost)).toBe(false);
  expect(moves).toEqual([]);
  expect(await submit(lost)).toBe(true);
  expect([...sessions]).toEqual([[FIRST_ID, { prompt: 'Lost answer', deleted: false }]]);
  expect(moves).toEqual([null, FIRST_ID]);
});

test('an edited prompt after a lost answer gets its own session', async () => {
  const sessions = serveSessions({ dropAnswers: 1 });
  mintedIds = [FIRST_ID, SECOND_ID];
  expect(await submit({ ...prompt, text: 'Before the edit' })).toBe(false);
  expect(await submit({ ...prompt, text: 'After the edit' })).toBe(true);
  expect([...sessions.values()].map((row) => row.prompt)).toEqual(['Before the edit', 'After the edit']);
  expect(moves).toEqual([null, SECOND_ID]);
});

test('a lost session the person deleted is not reopened: the prompt gets a new session', async () => {
  const sessions = serveSessions({ dropAnswers: 1 });
  mintedIds = [FIRST_ID, SECOND_ID];
  const lost = { ...prompt, text: 'Deleted before the retry' };
  expect(await submit(lost)).toBe(false);
  sessions.set(FIRST_ID, { prompt: lost.text, deleted: true });
  expect(await submit(lost)).toBe(true);
  expect(moves).toEqual([null, SECOND_ID]);
});
