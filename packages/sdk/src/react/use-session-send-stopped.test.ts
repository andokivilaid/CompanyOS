import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { useSyncStore } from '../browser/stores/sync-store';
import { useSessionWorkingStore } from '../browser/stores/session-working-store';
import { configureKortix } from '../core/http/config';
import { sessionStartKey, type SessionStartResult } from '../core/rest/projects-client';
import { setCurrentRuntime } from '../core/session/current-runtime';
import { type UseSessionResult, useSession } from './runtime-hooks';

/**
 * A prompt is a row in the session's inbox, and the server wakes a stopped box
 * to deliver it. So `useSession().send()` and `sendParts()` must reach the inbox
 * whatever the box is doing. A session the idle reaper stopped used to drop
 * every `send()` without a word and throw "runtime not ready" from
 * `sendParts()`: the composer cleared, and nothing happened.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = '00000000-0000-4000-8000-0000000000c1';
const SESSION_ID = 'kses_stopped';

const STOPPED: SessionStartResult = {
  stage: 'stopped',
  agent_name: 'default',
  retriable: true,
  sandbox: null,
  runtime_session_id: 'ses_stopped',
  runtime_url: null,
  reason: 'sandbox_stopped',
} as unknown as SessionStartResult;

let prompts: Array<{ parts: Array<{ type: string; text?: string }>; message_id?: string }>;
let renderer: ReactTestRenderer | null = null;
let queryClient: QueryClient;

beforeEach(() => {
  prompts = [];
  setCurrentRuntime(null);
  useSyncStore.getState().reset();
  useSessionWorkingStore.getState().reset();
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, init: RequestInit = {}) => {
    if (String(url).endsWith(`/sessions/${SESSION_ID}/prompts`) && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      prompts.push(body);
      return Response.json({ prompt_id: `p${prompts.length}`, state: 'queued', message_id: body.message_id });
    }
    return Response.json({});
  }) as unknown as typeof fetch;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), STOPPED);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  queryClient.clear();
});

function mountSession(): { current: UseSessionResult | null } {
  const ref: { current: UseSessionResult | null } = { current: null };
  function Host() {
    ref.current = useSession(PROJECT_ID, SESSION_ID, { replayStartStash: false });
    return null;
  }
  act(() => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient }, createElement(Host)));
  });
  return ref;
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));

describe('a session whose box is stopped takes a prompt', () => {
  test('send() posts it to the inbox', async () => {
    const session = mountSession();
    expect(session.current?.switched).toBe(false);
    await act(async () => session.current!.send('wake up and answer'));
    await settle();
    expect(prompts.map((prompt) => prompt.parts.map((part) => part.text).join(''))).toEqual(['wake up and answer']);
  });

  test('sendParts() posts it to the inbox instead of throwing "runtime not ready"', async () => {
    const session = mountSession();
    await act(async () => {
      await session.current!.sendParts([{ type: 'text', text: 'and this one' }]);
    });
    expect(prompts.map((prompt) => prompt.parts.map((part) => part.text).join(''))).toEqual(['and this one']);
  });

  // KRTX-6116: the server names a finished turn by its prompt's wire id. A receipt under any other
  // name cannot be told that its turn ended.
  test.each([
    ['with no host key', undefined],
    ['with a host key', 'queue-7'],
  ])('the receipt of a send %s carries the wire id the prompt was sent under', async (_name, clientMessageId) => {
    const session = mountSession();
    await act(async () => {
      await session.current?.sendParts([{ type: 'text', text: 'hi', id: 'prt_1' }], { clientMessageId });
    });
    expect(prompts[0]?.message_id).toStartWith('msg_');
    expect(useSessionWorkingStore.getState().receipts[SESSION_ID]).toMatchObject({
      messageId: prompts[0]?.message_id,
      acceptedAtMs: expect.any(Number),
    });
  });
});
