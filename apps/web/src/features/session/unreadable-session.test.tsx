import { configureKortix } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, test } from 'bun:test';
import { NextIntlClientProvider } from 'next-intl';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import messages from '../../../translations/en.json';
import { MissingSessionBoundary } from './missing-session-boundary';
import { UnreadableSession } from './unreadable-session';

const SESSION = '/workspaces/project/sessions/session';
const REQUESTS = '/workspaces/project/grant-requests';
const OPEN = { request_id: 'r1', requester_type: 'user', resource_type: 'session', resource_id: 'session', level: 'read', status: 'open', session_id: null };

let renderer: ReactTestRenderer | undefined;
let client: QueryClient;
afterEach(() => {
  act(() => renderer?.unmount());
  client.clear();
});

/** The API of one viewer: `state` says whether they may read the session and whether their request is open. */
function serve(state: { readable: boolean; requestable: boolean; open: boolean }) {
  const posted: unknown[] = [];
  configureKortix({
    backendUrl: 'http://api.test/v1',
    getToken: async () => 'synthetic-token',
    onError: () => {},
    fetch: async (url, init) => {
      const path = String(url).replace('http://api.test/v1', '');
      if (path === REQUESTS && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        state.open = true;
        return Response.json(OPEN, { status: 202 });
      }
      if (path === REQUESTS) return Response.json({ requests: state.open ? [OPEN] : [] });
      if (path !== SESSION) return Response.json({ error: `unexpected ${path}` }, { status: 500 });
      if (state.readable) return Response.json({ session_id: 'session', project_id: 'project' });
      const ask = state.requestable ? { request_access: { resource_type: 'session', resource_id: 'session', level: 'read' } } : {};
      return Response.json({ error: 'Not found', ...ask }, { status: 404 });
    },
  });
  return posted;
}

const text = () => JSON.stringify(renderer?.toJSON());
/** Wait until the page shows `expected`: the answers arrive one after another, at any speed. */
async function shows(expected: string) {
  const deadline = Date.now() + 4_000;
  while (!text().includes(expected) && Date.now() < deadline) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  }
  expect(text()).toContain(expected);
}

async function open() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    renderer = create(
      <NextIntlClientProvider locale="en" messages={messages}>
        <QueryClientProvider client={client}>
          <MissingSessionBoundary
            projectId="project"
            sessionId="session"
            pending={<span>Loading session</span>}
            fallback={<UnreadableSession projectId="project" sessionId="session" />}
          >
            <span>Live session</span>
          </MissingSessionBoundary>
        </QueryClientProvider>
      </NextIntlClientProvider>,
    );
  });
}

const submit = () => act(async () => renderer!.root.findByType('form').props.onSubmit({ preventDefault() {} }));
/** The next poll of the open requests. */
async function poll() {
  await act(async () => client.refetchQueries({ queryKey: qk.project.grantRequests('project') }));
}

test('a session that is gone offers no request, only the way back', async () => {
  serve({ readable: false, requestable: false, open: false });
  await open();
  await shows('Session not found');
  expect(text()).toContain('Back to workspace');
  expect(text()).not.toContain('Request access');
});

test('a private session offers Request access; asking waits, and an approval opens the session in place', async () => {
  const state = { readable: false, requestable: true, open: false };
  const posted = serve(state);
  await open();
  await shows('This session is private');
  expect(text()).toContain('Back to workspace');

  await submit();
  await shows('Waiting on approval');
  expect(posted).toEqual([{ resource_type: 'session', resource_id: 'session', level: 'read' }]);
  expect(renderer!.root.findAllByType('form')).toHaveLength(0);

  Object.assign(state, { readable: true, open: false });
  await poll();
  await shows('Live session');
});

test('a link opened again while the request is open still waits; a denial offers to ask again', async () => {
  const state = { readable: false, requestable: true, open: true };
  serve(state);
  await open();
  await shows('Waiting on approval');

  state.open = false;
  await poll();
  await shows('Your request was not approved');
  expect(renderer!.root.findAllByType('form')).toHaveLength(1);
});
