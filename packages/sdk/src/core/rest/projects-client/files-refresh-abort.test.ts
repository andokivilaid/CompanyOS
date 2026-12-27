import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { send } from '../../http/transport';
import { fetchWorkspaceFileRaw } from './files';

// After a 401, every caller on the rejected token waits for ONE shared token
// refresh. A caller that is canceled (its own signal or the transport deadline)
// while that refresh runs settles at once with AbortError. The refresh keeps
// running, and the other callers get the fresh token and their bytes. The raw
// file read and the transport are the real ones; the backend is loopback HTTP.

const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x01]);
let served: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(request) {
    const authorization = request.headers.get('authorization') ?? '';
    served.push(authorization);
    if (authorization === 'Bearer fresh') return new Response(bytes);
    return new Response('token expired', { status: 401 });
  },
});
afterAll(() => server.stop(true));

let current: string;
let refresh: Promise<string> | null;
let release: () => void;
let refreshReads: number;
let invalidated: string[];
let received401: number;

beforeEach(() => {
  served = [];
  current = 'stale';
  refresh = null;
  release = () => {};
  refreshReads = 0;
  invalidated = [];
  received401 = 0;
  // A host whose refresh is held until the test releases it.
  const getToken = Object.assign(
    async () => {
      if (!refresh) return current;
      refreshReads++;
      return refresh;
    },
    {
      invalidate: (rejected: string) => {
        invalidated.push(rejected);
        refresh = new Promise((resolve) => {
          release = () => {
            current = 'fresh';
            refresh = null;
            resolve('fresh');
          };
        });
      },
    },
  );
  configureKortix({
    backendUrl: `http://127.0.0.1:${server.port}/v1`,
    getToken,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (response.status === 401) received401++;
      return response;
    },
  });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// A test that fails before it releases must not leave its refresh in the
// transport's single-flight map for the next test.
afterEach(async () => {
  mock.restore();
  release();
  await tick();
});

async function bothWaitOnRefresh() {
  while (received401 < 2) await tick();
  await tick();
  expect(invalidated).toEqual(['stale']);
}

/** How a promise ended, read without awaiting it. */
function track(work: Promise<unknown>) {
  const outcome = { state: 'still waiting for refresh' };
  work.then(
    () => {
      outcome.state = 'resolved';
    },
    (error: Error) => {
      outcome.state = error.name;
    },
  );
  return outcome;
}

async function survivorBytes(survivor: Promise<Blob>) {
  return new Uint8Array(await (await survivor).arrayBuffer());
}

test('a canceled caller leaves the shared refresh at once; the other caller gets the bytes', async () => {
  const cancel = new AbortController();
  const canceled = track(
    fetchWorkspaceFileRaw('P1', 'logo.png', 'main', { signal: cancel.signal }),
  );
  const survivor = fetchWorkspaceFileRaw('P1', 'logo.png', 'main');
  await bothWaitOnRefresh();

  cancel.abort();
  await tick();
  expect(canceled.state).toBe('AbortError');

  release();
  expect(await survivorBytes(survivor)).toEqual(bytes);
  expect(refreshReads).toBe(1);
  // Two first sends, one replay: the canceled caller never replays.
  expect(served).toEqual(['Bearer stale', 'Bearer stale', 'Bearer fresh']);
});

test('a transport deadline while waiting on the refresh does not cancel it', async () => {
  // The first request's transport deadline fires when the test says so, not on the clock.
  const deadline = new AbortController();
  spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => deadline.signal);
  const deadlined = track(fetchWorkspaceFileRaw('P1', 'logo.png', 'main'));
  const survivor = fetchWorkspaceFileRaw('P1', 'logo.png', 'main');
  await bothWaitOnRefresh();

  deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  await tick();
  expect(deadlined.state).toBe('AbortError');
  expect(refresh).not.toBeNull();

  release();
  expect(await survivorBytes(survivor)).toEqual(bytes);
  expect(refreshReads).toBe(1);
  expect(served).toEqual(['Bearer stale', 'Bearer stale', 'Bearer fresh']);
});

test('a caller with no signal still waits for the refresh and replays', async () => {
  const unsignaled = send(
    `http://127.0.0.1:${server.port}/v1/workspaces/P1/files/raw?path=a`,
    {},
    { timeoutMs: null },
  );
  const signaled = fetchWorkspaceFileRaw('P1', 'logo.png', 'main', {
    signal: new AbortController().signal,
  });
  await bothWaitOnRefresh();

  release();
  const response = await unsignaled;
  expect(response.status).toBe(200);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  expect(await survivorBytes(signaled)).toEqual(bytes);
  expect(refreshReads).toBe(1);
  expect(served.filter((authorization) => authorization === 'Bearer fresh')).toHaveLength(2);
});
