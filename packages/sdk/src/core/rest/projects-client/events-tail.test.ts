import { afterEach, expect, test } from 'bun:test';
import { configureKortix, tailWorkspaceEvents, type WorkspaceEvent } from '../../../index';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  configureKortix({ backendUrl: 'http://tail.test/v1', getToken: async () => 'token' });
});

const event = (n: number): WorkspaceEvent => ({
  id: `event-${n}`, position: n, cursor: `77.${n}`, type: 'fixture.marker', source: 'fixture', subject: 'thread-1',
  time: '2026-12-01T00:00:00Z', recorded_at: '2026-12-01T00:00:00Z', data: { n }, actor: null,
  session_id: null, caused_by: null, root_id: 'root-1', depth: 0,
});
const stream = (...events: WorkspaceEvent[]) => new Response(events.map(row => `id: ${row.cursor}\ndata: ${JSON.stringify(row)}\n\n`).join(''), {
  headers: { 'content-type': 'text/event-stream' },
});

function serve(fn: (request: Request) => Response | Promise<Response>) {
  configureKortix({ backendUrl: 'http://tail.test/v1', getToken: async () => 'token', fetch: async (input, init) => fn(new Request(input, init)) });
}

test('the public tail uses the authorized stream with every filter and resumes after the last delivered event', async () => {
  const requests: Request[] = [];
  serve(request => {
    requests.push(request);
    // The list has a full hidden page. Only the server stream can scan past it.
    return new URL(request.url).pathname.endsWith('/stream') ? stream(event(requests.length)) : Response.json({ events: [], head_cursor: '999.0' });
  });
  const controller = new AbortController();
  const rows: WorkspaceEvent[] = [];
  for await (const row of tailWorkspaceEvents('workspace /1', {
    after: '77.0', types: ['fixture.*'], sources: ['fixture'], subject: 'thread-1', sessionId: 'session-1',
    root: 'root-1', handled: 'ignored', intervalMs: 1, signal: controller.signal,
  })) {
    rows.push(row);
    if (rows.length === 2) controller.abort();
  }
  expect(rows).toEqual([event(1), event(2)]);
  expect(requests.map(request => new URL(request.url).pathname)).toEqual([
    '/v1/workspaces/workspace%20%2F1/events/stream', '/v1/workspaces/workspace%20%2F1/events/stream',
  ]);
  expect(requests.map(request => new URL(request.url).searchParams.get('after'))).toEqual(['77.0', '77.1']);
  for (const request of requests) {
    expect(request.headers.get('authorization')).toBe('Bearer token');
    const query = new URL(request.url).searchParams;
    query.delete('after');
    expect(Object.fromEntries(query.entries())).toEqual({ type: 'fixture.*', source: 'fixture', subject: 'thread-1', session_id: 'session-1', root: 'root-1', handled: 'ignored' });
  }
});

test('from-now anchors once, reconnects at that head before any delivery, and refreshes the token', async () => {
  let tokenReads = 0;
  const requests: Request[] = [];
  configureKortix({ backendUrl: 'http://tail.test/v1', getToken: async () => `token-${++tokenReads}`, fetch: async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (!request.url.includes('/stream')) return Response.json({ events: [], head_cursor: '88.0' });
    return stream(...(requests.length === 2 ? [] : [event(3)]));
  } });
  const reader = tailWorkspaceEvents('p1', { intervalMs: 1 });
  expect((await reader.next()).value).toEqual(event(3));
  await reader.return(undefined);
  expect(requests.map(request => new URL(request.url).searchParams.get('after'))).toEqual([null, '88.0', '88.0']);
  expect(requests.map(request => request.headers.get('authorization'))).toEqual(['Bearer token-1', 'Bearer token-2', 'Bearer token-3']);
});

test.each([400, 401, 403, 404, 429])('HTTP %i is surfaced, not silently polled forever', async status => {
  serve(() => Response.json({ error: 'refused' }, { status }));
  await expect(tailWorkspaceEvents('p1', { after: '77.0' }).next()).rejects.toMatchObject({ status });
});

test('a server that answers HTML instead of SSE fails visibly', async () => {
  serve(() => new Response('<html>old server</html>', { headers: { 'content-type': 'text/html' } }));
  await expect(tailWorkspaceEvents('p1', { after: '77.0' }).next()).rejects.toThrow('text/event-stream');
});

test('an already aborted tail never asks for the head or opens a stream', async () => {
  let requests = 0;
  serve(() => { requests++; return stream(); });
  const controller = new AbortController();
  controller.abort();
  expect(await tailWorkspaceEvents('p1', { signal: controller.signal }).next()).toEqual({ done: true, value: undefined });
  expect(requests).toBe(0);
});

test('abort while reading closes the body and completes normally', async () => {
  const controller = new AbortController();
  let cancelled = false;
  serve(() => new Response(new ReadableStream<Uint8Array>({
    start(streamController) { streamController.enqueue(new TextEncoder().encode(': connected\n\n')); queueMicrotask(() => controller.abort()); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  expect(await tailWorkspaceEvents('p1', { after: '77.0', signal: controller.signal }).next()).toEqual({ done: true, value: undefined });
  expect(cancelled).toBe(true);
});

test('breaking iteration cancels the still-open response body', async () => {
  let cancelled = false;
  serve(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event(1))}\n\n`)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const reader = tailWorkspaceEvents('p1', { after: '77.0' });
  expect((await reader.next()).value).toEqual(event(1));
  await reader.return(undefined);
  expect(cancelled).toBe(true);
});

test('a broken transport reconnects from its last delivered row without duplicates', async () => {
  const after: Array<string | null> = [];
  configureKortix({ backendUrl: 'http://tail.test/v1', getToken: async () => 'token', eventStreamTransport: async function* (request) {
    after.push(new URL(request.url).searchParams.get('after'));
    if (after.length === 1) {
      yield { data: JSON.stringify(event(1)) };
      throw new Error('connection reset');
    }
    yield { data: JSON.stringify(event(2)) };
  } });
  const reader = tailWorkspaceEvents('p1', { after: '77.0', intervalMs: 1 });
  expect((await reader.next()).value).toEqual(event(1));
  expect((await reader.next()).value).toEqual(event(2));
  await reader.return(undefined);
  expect(after).toEqual(['77.0', '77.1']);
});

test('malformed stream data fails without moving to a made-up cursor', async () => {
  serve(() => new Response('data: {"id":"bad"}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  await expect(tailWorkspaceEvents('p1', { after: '77.0' }).next()).rejects.toThrow('Invalid workspace event frame');
});

test('abort during the initial head request completes normally', async () => {
  const controller = new AbortController();
  serve(request => new Promise((_, reject) => {
    request.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    queueMicrotask(() => controller.abort());
  }));
  expect(await tailWorkspaceEvents('p1', { signal: controller.signal }).next()).toEqual({ done: true, value: undefined });
});

test('terminal stream errors reach the configured host error handler', async () => {
  const errors: unknown[] = [];
  configureKortix({ backendUrl: 'http://tail.test/v1', getToken: async () => 'token', onError: error => errors.push(error), fetch: async () => Response.json({ error: 'unsupported stream' }, { status: 404 }) });
  await expect(tailWorkspaceEvents('p1', { after: '77.0' }).next()).rejects.toMatchObject({ status: 404 });
  expect(errors).toMatchObject([{ status: 404 }]);
});

test('an invalid backend URL fails instead of entering a network reconnect loop', async () => {
  configureKortix({ backendUrl: 'not an absolute URL', getToken: async () => 'token' });
  await expect(tailWorkspaceEvents('p1', { after: '77.0' }).next()).rejects.toBeInstanceOf(TypeError);
});
