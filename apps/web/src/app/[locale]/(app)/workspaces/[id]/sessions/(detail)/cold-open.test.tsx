import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { clearSessionFresh, markSessionFresh, type ProjectSession } from '@kortix/sdk';
import { qk, writeStartStash } from '@kortix/sdk/react';
import { useFirstPromptPreviewStore } from '@kortix/ui/composer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import messages from '../../../../../../../../translations/en.json';

/**
 * The first frame of a session opened cold (KRTX-5860). The view is mounted by
 * the `(detail)` layout in the navigation's first commit, so the frames the
 * route's loading boundary used to paint (the instant shell with the first
 * prompt and its agent, the saved-session skeleton) are now the view's own.
 * The real layout and the real session view render here; only their visual
 * leaves (and the chat under them) are probes that record what the
 * navigation's first commit drew.
 */

const win = new Window({ url: 'http://localhost:3000/' });
Object.assign(globalThis, { window: win, document: win.document, sessionStorage: win.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });

let params = { id: 'workspace-1', sessionId: 'A' };
const router = { push() {}, replace() {}, prefetch() {}, back() {}, refresh() {} };
mock.module('next/navigation', () => ({
  useParams: () => params,
  useRouter: () => router,
  usePathname: () => `/workspaces/${params.id}/sessions/${params.sessionId}`,
  useSearchParams: () => new URLSearchParams(),
}));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 'member@example.test' }, session: null, isLoading: false }),
}));

/** What each probe drew, in commit order; `commit` closes each commit of the route. */
const frames: string[] = [];
function Probe({ frame }: { frame: string }) {
  useLayoutEffect(() => {
    frames.push(frame);
  }, [frame]);
  return null;
}
/** After the layout's own layout effects in every commit of the route: what came before it is that commit's frame. */
function Commit() {
  useLayoutEffect(() => {
    frames.push('commit');
  });
  return null;
}
const workspace = await import('@kortix/ui/workspace');
mock.module('@kortix/ui/workspace', () => ({
  ...workspace,
  InstantSessionShell: ({ sessionId, boundAgentName }: { sessionId: string; boundAgentName?: string | null }) => (
    <Probe frame={`${sessionId}: instant shell, agent ${boundAgentName ?? 'none'}`} />
  ),
  SavedSessionSkeleton: ({ sessionId }: { sessionId: string }) => <Probe frame={`${sessionId}: saved-session skeleton`} />,
}));
const session = await import('@kortix/ui/session');
mock.module('@kortix/ui/session', () => ({ ...session, SessionChat: () => null }));

const { default: SessionsLayout } = await import('./layout');
const { default: SessionLoading } = await import('./[sessionId]/loading');

let host: HTMLElement;
let root: Root;
let queryClient: QueryClient;

function reset() {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  frames.length = 0;
}
reset();
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  useFirstPromptPreviewStore.setState({ previewBySession: {} });
  sessionStorage.clear();
  for (const id of ['new-1', 'new-2']) clearSessionFresh(id);
  reset();
});
afterAll(() => mock.restore());

function open(sessionId: string) {
  params = { id: 'workspace-1', sessionId };
  act(() => {
    root.render(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <SessionsLayout>
            <SessionLoading />
          </SessionsLayout>
          <Commit />
        </QueryClientProvider>
      </NextIntlClientProvider>,
    );
  });
}

/** The project's pulsing mark: the frame a cold open must never show in front of the session. */
const projectMark = () => host.querySelector('[data-slot="project-pending-screen"]');

test('a session sent from the home composer draws the instant shell with its selected agent', () => {
  // What the home composer leaves behind before it navigates: a fresh session,
  // the picks (the prompt itself rode in the create), and the bubble's text.
  markSessionFresh('new-1');
  writeStartStash('new-1', { prompt: '', agent: 'writer', model: null, variant: null });
  useFirstPromptPreviewStore.getState().setFirstPromptPreview('new-1', 'Draft a note', []);
  open('new-1');
  expect(frames.slice(0, 2)).toEqual(['new-1: instant shell, agent writer', 'commit']);
  expect(projectMark()).toBeNull();
});

test('a session this tab just created without a prompt draws the instant shell', () => {
  markSessionFresh('new-2');
  open('new-2');
  expect(frames.slice(0, 2)).toEqual(['new-2: instant shell, agent none', 'commit']);
  expect(projectMark()).toBeNull();
});

test('an existing session opened from the sidebar draws the saved-session skeleton', () => {
  // The sidebar has already listed it.
  const row: ProjectSession = {
    session_id: 'saved-1',
    account_id: 'account-1',
    project_id: 'workspace-1',
    branch_name: 'session/saved-1',
    base_ref: 'main',
    sandbox_provider: null,
    sandbox_id: null,
    sandbox_url: null,
    name: 'Saved',
    custom_name: null,
    agent_name: 'default',
    status: 'running',
    error: null,
    metadata: {},
    created_at: '2026-12-21T00:00:00Z',
    updated_at: '2026-12-21T00:00:00Z',
  };
  queryClient.setQueryData(qk.project.sessions('workspace-1'), [row]);
  open('saved-1');
  expect(frames.slice(0, 2)).toEqual(['saved-1: saved-session skeleton', 'commit']);
  expect(projectMark()).toBeNull();
});
