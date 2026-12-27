import { afterAll, beforeEach, expect, mock, test } from 'bun:test';

// Same harness as `./use-chrome-connections.test.ts`: react-query is reduced
// to identity functions so a hook's pieces can be read directly.

const reads: string[] = [];
let answer: unknown = null;

mock.module('@tanstack/react-query', () => ({
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => ({ setQueryData: () => undefined }),
}));

// The network is the seam: replacing the status module with `mock.module`
// would replace it for every later test file in the same process.
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { createKortix } = await import('../core/client/kortix');
// The read is authenticated: a client with a token, as a host creates it.
createKortix({ backendUrl: 'http://api/v1', getToken: async () => 'tok' });
const { clearSessionRuntime, setSessionRuntime } = await import('../core/session/session-runtime-registry');
const { qk } = await import('./query-keys');
const { readSessionComputer, sessionComputerPollMs } = await import('./use-session-computer');

const STATUS: import('../core/session/computer-status').SessionComputerStatus = {
  linked: false,
  computer: null,
  allows: { files: false, write: false, clipboard: false, open: false, notify: false },
  mount: { state: 'none' },
  mapped: [],
  unavailable: { reason: 'no_computer', message: 'Connect your computer to Kortix first.' },
  since: null,
};

beforeEach(() => {
  reads.length = 0;
  answer = STATUS;
  globalThis.fetch = (async (input: string | URL | Request) => {
    reads.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  clearSessionRuntime('P', 'S');
});

test('the key nests under the session', () => {
  expect(qk.project.sessionComputer('P', 'S')).toEqual([...qk.project.session('P', 'S'), 'computer']);
});

test("no runtime yet: no request, and the poll checks again in 3 s", async () => {
  const read = await readSessionComputer('P', 'S');
  expect(read).toEqual({ runtime: false, status: null });
  expect(reads).toEqual([]);
  expect(sessionComputerPollMs(read)).toBe(3_000);
});

test("reads THIS session's runtime, never asks for a link from a poll, then polls every 30 s", async () => {
  setSessionRuntime('P', 'S', {
    runtimeSessionId: 'rs',
    opencodeSessionId: 'rs',
    runtimeUrl: 'http://api/p/sb-1/8000',
    sandboxId: 'sb-1',
  });
  const read = await readSessionComputer('P', 'S');
  expect(reads).toEqual(['http://api/p/sb-1/8000/kortix/computer']);
  expect(read).toEqual({ runtime: true, status: STATUS });
  expect(sessionComputerPollMs(read)).toBe(30_000);
});

test('an explicit link asks the daemon with link=1', async () => {
  setSessionRuntime('P', 'S', {
    runtimeSessionId: 'rs',
    opencodeSessionId: 'rs',
    runtimeUrl: 'http://api/p/sb-1/8000',
    sandboxId: 'sb-1',
  });
  await readSessionComputer('P', 'S', true);
  expect(reads).toEqual(['http://api/p/sb-1/8000/kortix/computer?link=1']);
});

test('a daemon older than the computer link (null): the poll stops', () => {
  expect(sessionComputerPollMs({ runtime: true, status: null })).toBe(false);
});

test('before the first answer the poll waits for it', () => {
  expect(sessionComputerPollMs(undefined)).toBe(3_000);
});

test('a failed read never polls faster than every 30 s', () => {
  expect(sessionComputerPollMs(undefined, true)).toBe(30_000);
});
