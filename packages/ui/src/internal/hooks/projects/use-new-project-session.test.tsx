import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const window = new Window({ url: 'http://localhost' });
const originals = ['window', 'document', 'localStorage', 'sessionStorage', 'IS_REACT_ACT_ENVIRONMENT'].map(
  (key) => ({ key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) }),
);
for (const [key, value] of Object.entries({
  window,
  document: window.document,
  localStorage: window.localStorage,
  sessionStorage: window.sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  Object.defineProperty(globalThis, key, { value, configurable: true });
}
afterAll(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  window.happyDOM.abort();
});

const toast = await import('../../../primitives/toast');
mock.module('../../../primitives/toast', () => ({
  ...toast,
  errorToast: () => {},
  loadingToast: <T,>(_message: string, work: Promise<T>) => work,
}));

const { configureKortix } = await import('@kortix/sdk');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const { TestUiHost } = await import('../../../test-utils/ui-host');
const { useProjectHomeSend } = await import('../../../workspace/layout/use-project-home-send');
const { useNewSessionGuardStore } = await import('./new-session-guard');
const { useNewProjectSession } = await import('./use-new-project-session');

/**
 * KRTX-5754: a create whose answer is lost, then sent again. The send and the
 * create hook are the real ones over the real SDK transport. The server is a
 * fake with the API's own rule: a `session_id` names one session forever, a
 * second create under it answers 409, and a deleted session reads as 404.
 */
const PROJECT = 'synthetic-project';
const TEXT = 'Synthetic prompt: summarize the attached archive';

interface StoredSession {
  prompt: string;
  deleted?: boolean;
}
const sessions = new Map<string, StoredSession>();
const live = () => [...sessions.values()].filter((session) => !session.deleted).map((s) => s.prompt);
/** What happens to the next create's answer, once. */
let nextAnswer: 'drop' | 'refuse' | 'conflict' | null = null;
/** What the next reads of a session answer: 404 (the first create had not committed yet) or 403. */
let nextReads: number[] = [];
/** The next write of a session's scope fails, once. */
let failScopeWrite = false;
const reported: string[] = [];
const opened: string[] = [];
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  sessions.clear();
  reported.length = 0;
  opened.length = 0;
  nextAnswer = null;
  nextReads = [];
  failScopeWrite = false;
  configureKortix({
    backendUrl: 'https://api.test',
    getToken: async () => 'token',
    onError: (error) => void reported.push(error instanceof Error ? error.message : String(error)),
    fetch: async (url, init) => {
      const target = new URL(String(url));
      const id = /\/sessions\/([^/]+)$/.exec(target.pathname)?.[1];
      if (init?.method === 'POST' && target.pathname.endsWith('/sessions')) {
        const answer = nextAnswer;
        nextAnswer = null;
        if (answer === 'refuse')
          return Response.json({ error: 'No agents available to you' }, { status: 403 });
        // A create that rolled back on another unique key answers the same 409 and leaves no session.
        if (answer === 'conflict')
          return Response.json({ error: 'Taken', code: 'session_already_exists' }, { status: 409 });
        const body = JSON.parse(String(init.body)) as {
          session_id: string;
          pending_prompt?: { text: string };
        };
        if (sessions.has(body.session_id))
          return Response.json(
            { error: 'A session with this id already exists', code: 'session_already_exists' },
            { status: 409 },
          );
        sessions.set(body.session_id, { prompt: body.pending_prompt?.text ?? '' });
        if (answer === 'drop') throw new TypeError('Failed to fetch');
        return Response.json({ session_id: body.session_id, project_id: PROJECT }, { status: 201 });
      }
      if ((init?.method ?? 'GET') === 'GET' && id) {
        const found = sessions.get(id);
        const status = nextReads.shift() ?? (found && !found.deleted ? 200 : 404);
        return Response.json(
          status === 200 ? { session_id: id, project_id: PROJECT } : { error: 'Unreadable' },
          { status },
        );
      }
      if (init?.method === 'PUT' && target.pathname.endsWith('/scope') && failScopeWrite) {
        failScopeWrite = false;
        return Response.json({ error: 'Scope not saved' }, { status: 500 });
      }
      return Response.json({});
    },
  });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  useNewSessionGuardStore.setState({ pending: {} });
  setSystemTime();
});

function mount() {
  let hook: ReturnType<typeof useProjectHomeSend> | undefined;
  render(() => {
    hook = useProjectHomeSend(PROJECT);
    return null;
  });
  return async (text: string): Promise<'sent' | 'refused'> => {
    let outcome: 'sent' | 'refused' = 'sent';
    await act(async () => {
      await hook?.send(text, undefined, {}).catch(() => {
        outcome = 'refused';
      });
    });
    return outcome;
  };
}

function render(Probe: () => null) {
  const router = {
    push: (href: string) => void opened.push(href),
    replace() {},
    prefetch() {},
    back() {},
  };
  act(() => {
    renderer = create(
      <IntlTestProvider locale="en" onError={() => {}}>
        <TestUiHost viewerId="synthetic-viewer" router={router}>
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <Probe />
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    );
  });
}

test('a create whose answer is lost, sent again, leaves one session with one first prompt', async () => {
  const send = mount();
  nextAnswer = 'drop';
  expect(await send(TEXT)).toBe('refused');
  expect(live()).toEqual([TEXT]);

  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
  // The person lands on the session the lost answer named.
  const [sessionId] = sessions.keys();
  expect(opened).toEqual([expect.stringContaining(sessionId!)]);
});

test('leaving the composer and coming back still finds the lost create', async () => {
  let send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  act(() => renderer?.unmount());

  send = mount();
  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
});

test('a retry that overtakes the first create meets its 409 and opens that session, with no second error', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  reported.length = 0;
  nextReads = [404];

  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
  expect(opened).toHaveLength(1);
  expect(reported).toEqual([]);
});

test('a 409 whose session cannot be read is not taken for a deleted one: no second session', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  nextReads = [404, 403];
  expect(await send(TEXT)).toBe('refused');
  expect(live()).toEqual([TEXT]);
  // The id is still known, so the next Send opens the session.
  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
});

test('a refused retry says nothing about the first create: its session is still found', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  // The first create is not visible yet, and the retry meets a billing or agent refusal.
  nextReads = [404];
  nextAnswer = 'refuse';
  expect(await send(TEXT)).toBe('refused');

  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
});

test('the same words much later are a new message, not a retry', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT, TEXT]);
});

test('an edited prompt is another message: it gets its own session', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  expect(await send(`${TEXT}, in German`)).toBe('sent');
  expect(live()).toEqual([TEXT, `${TEXT}, in German`]);
});

test('the same prompt after the lost session was deleted starts a new session', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  for (const session of sessions.values()) session.deleted = true;

  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
  expect(sessions.size).toBe(2);
  expect(reported).toHaveLength(1);
});

test('a delivered prompt is not remembered: sending it again starts a second session', async () => {
  for (let sent = 0; sent < 2; sent++) {
    expect(await mount()(TEXT)).toBe('sent');
    act(() => renderer?.unmount());
    useNewSessionGuardStore.setState({ pending: {} });
  }
  expect(live()).toEqual([TEXT, TEXT]);
});

test('a refused create leaves nothing behind, and the next Send creates one session', async () => {
  const send = mount();
  nextAnswer = 'refuse';
  expect(await send(TEXT)).toBe('refused');
  expect(live()).toEqual([]);
  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
});

test('a create with no overrides mints an id and opens its session', async () => {
  let start: ReturnType<typeof useNewProjectSession> | undefined;
  render(() => {
    start = useNewProjectSession(PROJECT);
    return null;
  });
  await act(async () => {
    await new Promise<void>((resolve, reject) =>
      start?.({ onNavigate: () => resolve(), onError: () => reject(new Error('The create failed')) }),
    );
  });
  expect(live()).toEqual(['']);
  expect(opened).toHaveLength(1);
});

test('a session whose scope was not saved is the one the same create sent again opens', async () => {
  let start: ReturnType<typeof useNewProjectSession> | undefined;
  render(() => {
    start = useNewProjectSession(PROJECT);
    return null;
  });
  const send = async () => {
    let outcome = 'sent';
    await act(async () => {
      await new Promise<void>((resolve) =>
        start?.({
          create: { pending_prompt: { text: TEXT } },
          scope: {
            draft: { secrets: ['SYNTHETIC_KEY'] },
            availability: { secrets: true, connector_bindings: true },
          },
          onNavigate: () => resolve(),
          onError: () => {
            outcome = 'refused';
            resolve();
          },
        }),
      );
    });
    return outcome;
  };
  failScopeWrite = true;
  expect(await send()).toBe('refused');
  expect(live()).toEqual([TEXT]);
  expect(await send()).toBe('sent');
  expect(live()).toEqual([TEXT]);
});

test('the read that settles a 409 reports its failure, so the refused Send is not silent', async () => {
  const send = mount();
  nextAnswer = 'drop';
  await send(TEXT);
  reported.length = 0;
  nextReads = [404, 403];
  expect(await send(TEXT)).toBe('refused');
  expect(reported).toEqual(['Unreadable']);
  expect(await send(TEXT)).toBe('sent');
});

test('a first create answered 409 with no session under its id is created under another one', async () => {
  const send = mount();
  nextAnswer = 'conflict';
  expect(await send(TEXT)).toBe('sent');
  expect(live()).toEqual([TEXT]);
  expect(opened).toHaveLength(1);
});
