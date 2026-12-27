import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionStartKey, type SessionDrives, type SessionLog, type SessionStartResult } from '@kortix/sdk';
import {
  sessionDrivesQueryOptions,
  useActiveSandboxProxyContext,
  useSession,
  useSessionStateStore,
} from '@kortix/sdk/react';
import { sessionDriveFileFor } from '@kortix/ui/internal/files/session-drive-files';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useEffect, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The session views stay mounted across switches (KRTX-5860): a switch back to
 * one of the last three opened sessions re-shows its view instead of mounting a
 * new one, and only the visible view runs effects (stream, presence, polling).
 *
 * The view is a probe: it records each mount (its state is created once per
 * mount) and which views have their effects running, and it binds its session
 * with the real `useSession`, as the session view does, over cached ready
 * `/start` answers (one box per session).
 */

const golden: SessionLog = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../../../../../../packages/api-contract/src/__tests__/fixtures/session-log/golden21.v2.json'),
    'utf8',
  ),
);

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });

let params: { id: string; sessionId: string } = { id: 'workspace-1', sessionId: 'A' };
mock.module('next/navigation', () => ({ useParams: () => params }));

const mounts: string[] = [];
const running = new Set<string>();
/** What each view's computer panel committed: the tab's runtime, read once the session reports `switched`. */
const panelCommits: string[] = [];
function ComputerPanel({ sessionId }: { sessionId: string }) {
  const { serverUrl } = useActiveSandboxProxyContext();
  useLayoutEffect(() => {
    panelCommits.push(`${sessionId} ${serverUrl}`);
  });
  return null;
}
/**
 * Where each view's file panel read `/drives/me/notes.md` from: the drive behind
 * the open session's mount, or `sandbox` when no drive scope resolved it (the
 * file client then asks the box, which does not serve `/drives`).
 */
const driveReads: string[] = [];
function DriveFilePanel({ sessionId }: { sessionId: string }) {
  // A passive effect, as a file query's first fetch.
  useEffect(() => {
    void sessionDriveFileFor('/drives/me/notes.md').then((file) =>
      driveReads.push(`${sessionId}:${file?.driveId ?? 'sandbox'}`),
    );
  }, [sessionId]);
  return null;
}
function ProbeView({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  useState(() => mounts.push(sessionId));
  const { switched } = useSession(projectId, sessionId, { chatEngine: false, replayStartStash: false });
  useEffect(() => {
    running.add(sessionId);
    return () => {
      running.delete(sessionId);
    };
  }, [sessionId]);
  return (
    <p data-session={sessionId}>
      {sessionId}
      {switched && <ComputerPanel sessionId={sessionId} />}
      {switched && <DriveFilePanel sessionId={sessionId} />}
    </p>
  );
}
mock.module('./[sessionId]/project-session-view', () => ({ ProjectSessionRoute: ProbeView }));

const { default: SessionsLayout } = await import('./layout');
const { default: SessionLoading } = await import('./[sessionId]/loading');

/** Reads the tab's runtime the way the computer, files, terminal and git panels do. */
function RuntimeProbe() {
  return <output data-runtime={useActiveSandboxProxyContext().serverUrl} />;
}

function readyOn(sessionId: string): SessionStartResult {
  return {
    stage: 'ready',
    agent_name: 'default',
    retriable: false,
    sandbox: {
      sandbox_id: sessionId,
      session_id: sessionId,
      project_id: 'workspace-1',
      account_id: 'acct',
      provider: 'platinum',
      external_id: `sbx_${sessionId}`,
      base_url: null,
      status: 'active',
      config: {},
      metadata: {},
      last_used_at: null,
      created_at: '2026-12-19T00:00:00Z',
      updated_at: '2026-12-19T00:00:00Z',
    },
    runtime_session_id: `ses_${sessionId}`,
    runtime_url: `/p/sbx_${sessionId}/8000`,
    reason: 'unchanged',
  };
}

let host: HTMLElement;
let root: Root;
let queryClient: QueryClient;

function open(sessionId: string) {
  params = { id: 'workspace-1', sessionId };
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SessionsLayout>
          <SessionLoading />
        </SessionsLayout>
        <RuntimeProbe />
      </QueryClientProvider>,
    );
  });
}

/** A navigation out of the session routes (the session list, the project home): the layout unmounts. */
function leave() {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <RuntimeProbe />
      </QueryClientProvider>,
    );
  });
}

/** The kept views in DOM order, each with whether it is shown. */
function views() {
  return [...host.querySelectorAll<HTMLElement>('[data-session]')].map(
    (el) => `${el.dataset.session}${el.style.display === 'none' ? ' (hidden)' : ''}`,
  );
}

function reset() {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  // A fresh ready answer is served from cache, so no /start fetch runs.
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const id of ['A', 'B', 'C', 'D']) {
    queryClient.setQueryData(sessionStartKey('workspace-1', id), readyOn(id));
    queryClient.setQueryData<SessionDrives>(sessionDrivesQueryOptions('workspace-1', id, true).queryKey, {
      drives: [
        { driveId: `drive_${id}`, name: 'Me', kind: 'project', mountPath: '/drives/me', readOnly: false, subdir: '/Users/me' },
      ],
      personal: true,
    });
  }
  mounts.length = 0;
  running.clear();
  panelCommits.length = 0;
  driveReads.length = 0;
}
reset();

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  reset();
});
afterAll(() => mock.restore());

test('a switch back to one of the last three opened sessions mounts no new view', () => {
  open('A');
  open('B');
  open('C');
  open('A');
  open('B');
  expect(mounts).toEqual(['A', 'B', 'C']);
  // DOM order is the order of first open: showing a view never moves it.
  expect(views()).toEqual(['A (hidden)', 'B', 'C (hidden)']);
});

test('only the visible view runs its effects', () => {
  open('A');
  open('B');
  expect([...running]).toEqual(['B']);
  open('A');
  expect([...running]).toEqual(['A']);
});

test('the shown view binds the tab to its own computer, also when it was kept hidden', () => {
  const runtime = () => host.querySelector<HTMLElement>('[data-runtime]')?.dataset.runtime ?? '';
  open('A');
  expect(runtime()).toContain('/p/sbx_A/');
  open('B');
  expect(runtime()).toContain('/p/sbx_B/');
  open('A');
  expect(runtime()).toContain('/p/sbx_A/');
  leave();
  expect(runtime()).not.toContain('/p/sbx_');
});

test("a view shown again never commits its panels on the computer of the session it left", () => {
  open('A');
  open('B');
  panelCommits.length = 0;
  open('A');
  expect(panelCommits.length).toBeGreaterThan(0);
  expect(panelCommits.filter((commit) => !commit.startsWith('A ') || !commit.includes('/p/sbx_A/'))).toEqual([]);
});

test("a view's drive files resolve against its own session's mounts while its route segment still loads", async () => {
  // `children` is the segment's loading boundary throughout: the destination
  // segment has not resolved, but the view above it is already shown.
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  open('A');
  await settle();
  open('B');
  await settle();
  open('A');
  await settle();
  expect(driveReads).toEqual(['A:drive_A', 'B:drive_B', 'A:drive_A']);
  // Out of the session routes no session is open: a drive path resolves against none.
  leave();
  expect(await sessionDriveFileFor('/drives/me/notes.md')).toBeNull();
});

test('a kept view keeps its transcript while hidden; it goes when the view is evicted', () => {
  const thread = golden.threads[0]!;
  const held = (id: string) => useSessionStateStore.getState().sessionLogs[id]?.messages[thread.thread_id]?.length ?? 0;
  open('A');
  // The pages A's reader had read, older ones included.
  act(() => {
    const { messages, ...head } = thread;
    useSessionStateStore.getState().applySessionLogPage('A', {
      session: {},
      generation: 1,
      threads: [head],
      thread_id: thread.thread_id,
      messages,
      has_more: false,
    });
  });
  expect(held('A')).toBe(thread.messages.length);
  open('B');
  expect(held('A')).toBe(thread.messages.length);
  open('A');
  expect(held('A')).toBe(thread.messages.length);
  open('B');
  open('C');
  open('D');
  expect(views()).toEqual(['B (hidden)', 'C (hidden)', 'D']);
  expect(held('A')).toBe(0);
});

test('a fourth session evicts the least recently shown one, which mounts again when reopened', () => {
  open('A');
  open('B');
  open('C');
  open('A');
  open('D');
  expect(views()).toEqual(['A (hidden)', 'C (hidden)', 'D']);
  open('B');
  expect(mounts).toEqual(['A', 'B', 'C', 'D', 'B']);
  expect(views()).toEqual(['A (hidden)', 'D (hidden)', 'B']);
});

test('the session boundary draws nothing beside the view while the segment loads', () => {
  open('A');
  // The view and the runtime probe; nothing from the loading boundary.
  expect([...host.children].map((el) => el.tagName)).toEqual(['P', 'OUTPUT']);
  expect(views()).toEqual(['A']);
});
