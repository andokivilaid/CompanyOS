import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Activity, createElement, type ReactNode, useLayoutEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { sessionStartKey, type SessionStartResult } from '../core/rest/projects-client';
import { noteSessionDeleted } from '../core/http/session-stopped';
import { getCurrentRuntimeSandboxId, setCurrentRuntime } from '../core/session/current-runtime';
import { useSession } from './runtime-hooks';
import { useCurrentRuntime } from './use-current-runtime';

/**
 * A session keeps its `sandbox_id` (the session id) while its box changes: a
 * restored or re-provisioned session boots a new one. The view must
 * follow the new box as soon as `/start` names it. It used to key the switch on
 * `sandbox_id`, so it stayed bound to the deleted box ("Lost contact") until a
 * reload.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = 'proj_box';
const SESSION_ID = 'kses_box';

function readyOn(externalId: string, sessionId = SESSION_ID): SessionStartResult {
  return {
    stage: 'ready',
    agent_name: 'default',
    retriable: false,
    sandbox: {
      sandbox_id: sessionId,
      session_id: sessionId,
      project_id: PROJECT_ID,
      account_id: 'acct',
      provider: 'platinum',
      external_id: externalId,
      base_url: null,
      status: 'active',
      config: {},
      metadata: {},
      last_used_at: null,
      created_at: '2026-10-09T00:00:00Z',
      updated_at: '2026-10-09T00:00:00Z',
    } as unknown as NonNullable<SessionStartResult['sandbox']>,
    runtime_session_id: 'ses_box',
    runtime_url: `/p/${externalId}/8000`,
    reason: 'unchanged',
  };
}

let renderer: ReactTestRenderer | null = null;
let queryClient: QueryClient;

function mount(node: ReactNode) {
  act(() => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient }, node));
  });
}

beforeEach(() => {
  setCurrentRuntime(null);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  queryClient.clear();
});

describe('useSession follows the session to a new box', () => {
  test('a ready answer naming a new box re-points the runtime without a reload', async () => {
    // A fresh ready answer is served from cache for 30 s, so no /start fetch runs.
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), readyOn('sbx_old'));
    function Host() {
      useSession(PROJECT_ID, SESSION_ID, { chatEngine: false, replayStartStash: false });
      return null;
    }
    mount(createElement(Host));
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_old');

    // Stop deleted the old box; the wake booted a new one under the same sandbox id.
    await act(async () => {
      queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), readyOn('sbx_new'));
      // React Query notifies its observers on the next tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_new');
  });
});

describe('useSession in a kept session view (KRTX-5860)', () => {
  // The web app keeps the last opened session views mounted, each in an
  // `<Activity>`: hiding one runs its effect cleanups (the runtime is released),
  // showing it again runs its effects again. The shown view must take the runtime
  // back; it used to skip that because it had already switched to the same box.
  // What each view's computer panel committed: it renders once the session reports
  // `switched`, and reads the tab's runtime like the files, terminal and git panels.
  let committed: string[] = [];
  function ComputerPanel({ sessionId }: { sessionId: string }) {
    const box = useCurrentRuntime((state) => state.sandboxId);
    useLayoutEffect(() => {
      committed.push(`${sessionId}:${box}`);
    });
    return null;
  }
  function SessionView({ sessionId }: { sessionId: string }) {
    const { switched } = useSession(PROJECT_ID, sessionId, { chatEngine: false, replayStartStash: false });
    return switched ? createElement(ComputerPanel, { sessionId }) : null;
  }
  function Views({ visible }: { visible: string }) {
    return createElement(
      'div',
      null,
      ['kses_a', 'kses_b'].map((id) =>
        createElement(Activity, {
          key: id,
          mode: id === visible ? 'visible' : 'hidden',
          children: createElement(SessionView, { sessionId: id }),
        }),
      ),
    );
  }

  test('a session shown again takes the runtime back from the one it left', () => {
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, 'kses_a'), readyOn('sbx_a', 'kses_a'));
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, 'kses_b'), readyOn('sbx_b', 'kses_b'));
    mount(createElement(Views, { visible: 'kses_a' }));
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_a');

    const show = (visible: string) =>
      act(() => renderer?.update(createElement(QueryClientProvider, { client: queryClient }, createElement(Views, { visible }))));
    show('kses_b');
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_b');

    show('kses_a');
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_a');
  });

  test('a session shown again never lets its panels commit the box of the session it left', () => {
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, 'kses_a'), readyOn('sbx_a', 'kses_a'));
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, 'kses_b'), readyOn('sbx_b', 'kses_b'));
    mount(createElement(Views, { visible: 'kses_a' }));
    const show = (visible: string) =>
      act(() => renderer?.update(createElement(QueryClientProvider, { client: queryClient }, createElement(Views, { visible }))));
    show('kses_b');
    committed = [];
    show('kses_a');
    expect(committed.length).toBeGreaterThan(0);
    expect(committed.filter((entry) => entry !== 'kses_a:sbx_a')).toEqual([]);
  });
});

describe('useSession after its session is deleted', () => {
  test('stops /start and leaves the box, so nothing reads the deleted session', async () => {
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), readyOn('sbx_live'));
    const seen: boolean[] = [];
    function Host() {
      seen.push(useSession(PROJECT_ID, SESSION_ID, { chatEngine: false, replayStartStash: false }).switched);
      return null;
    }
    mount(createElement(Host));
    expect(seen.at(-1)).toBe(true);
    const start = () => queryClient.getQueryCache().find({ queryKey: sessionStartKey(PROJECT_ID, SESSION_ID) });
    expect(start()?.isDisabled()).toBe(false);

    await act(async () => {
      noteSessionDeleted('kses_other');
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(seen.at(-1)).toBe(true);

    await act(async () => {
      noteSessionDeleted(SESSION_ID);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(seen.at(-1)).toBe(false);
    expect(start()?.isDisabled()).toBe(true);
  });
});
