import { describe, expect, setSystemTime, spyOn, test } from 'bun:test';

import { callSandbox, page, type Sandbox } from './index';

const ctx = (dispatch: (r: Request) => Promise<Response>, deadlineInMs: number) =>
  ({ authorization: 'Bearer x', origin: 'http://api.test', headers: new Headers(), dispatch, deadline: Date.now() + deadlineInMs }) as Parameters<typeof callSandbox>[0];

describe('callSandbox', () => {
  const session = '/v1/projects/p/sessions/s';
  const base = '/v1/p/ext1/8000';
  const ready = {
    stage: 'ready',
    runtime_url: base,
    observation: { runtime: { state: 'ready' } },
  };

  test.each([
    { name: 'fresh ready GET without a previous URL', method: 'GET', previous: null, start: ready, waits: 0 },
    { name: 'still starting', method: 'GET', previous: null, start: { ...ready, stage: 'starting' }, waits: 1 },
    { name: 'older ready payload', method: 'GET', previous: null, start: { ...ready, observation: undefined }, waits: 1 },
    { name: 'sticky ready without fresh proof', method: 'GET', previous: null, start: { ...ready, observation: { runtime: { state: 'unreachable' } } }, waits: 1 },
    { name: 'already tried an existing proxy URL', method: 'GET', previous: base, start: { ...ready, runtime_url: '/p/replacement/8000' }, waits: 1 },
    { name: 'command POST', method: 'POST', previous: null, start: ready, waits: 1 },
  ])('$name', async ({ method, previous, start, waits }) => {
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
    const seen: string[] = [];
    try {
      const dispatch = async (r: Request) => {
        const path = new URL(r.url).pathname;
        seen.push(`${r.method} ${path}`);
        if (path === `${session}/start`) return Response.json(start);
        if (seen.length === 1 && previous) return Response.json({ retry: true }, { status: 503 });
        return new Response('exact daemon response');
      };
      expect(await callSandbox(ctx(dispatch, 60_000), { session, base: previous }, method, '/file'))
        .toEqual({ status: 200, body: 'exact daemon response' });
      expect(seen).toEqual([
        ...(previous ? [`${method} ${base}/file`] : []),
        `POST ${session}/start`, `${method} ${base}/file`,
      ]);
      expect(sleep.mock.calls).toEqual(waits ? [[2_000]] : []);
    } finally {
      sleep.mockRestore();
    }
  });

  test('a retryable proxy miss after fresh readiness still waits before retrying', async () => {
    const order: string[] = [];
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => { order.push('wait'); });
    try {
      const dispatch = async (r: Request) => {
        order.push(r.method);
        if (r.method === 'POST') return Response.json(ready);
        if (order.filter(method => method === 'GET').length === 1) return Response.json({ retry: true }, { status: 503 });
        return new Response('exact daemon response');
      };
      expect(await callSandbox(ctx(dispatch, 60_000), { session, base: null }, 'GET', '/file'))
        .toEqual({ status: 200, body: 'exact daemon response' });
      expect(order).toEqual(['POST', 'GET', 'wait', 'GET']);
      expect(sleep.mock.calls).toEqual([[2_000]]);
    } finally {
      sleep.mockRestore();
    }
  });

  test('ready without a proxy URL keeps waiting, then returns the starting response', async () => {
    const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => {
      setSystemTime(new Date(Date.now() + 60_000));
    });
    try {
      const dispatch = async (r: Request) => {
        expect(new URL(r.url).pathname).toBe(`${session}/start`);
        return Response.json({ ...ready, runtime_url: null });
      };
      expect(await callSandbox(ctx(dispatch, 60_000), { session, base: null }, 'GET', '/file')).toEqual({
        status: 504, body: 'The sandbox is still starting. Call again; it keeps booting.',
      });
      expect(sleep.mock.calls).toEqual([[2_000]]);
    } finally {
      sleep.mockRestore();
      setSystemTime();
    }
  });

  test('returns an ambiguous daemon response without another attempt', async () => {
    const dispatch = async (r: Request) => {
      expect(new URL(r.url).pathname).toBe(`${base}/file`);
      return new Response('ambiguous upstream error', { status: 502 });
    };
    expect(await callSandbox(ctx(dispatch, 60_000), { session, base }, 'POST', '/file'))
      .toEqual({ status: 502, body: 'ambiguous upstream error' });
  });

  test('returns a Start denial without dispatching to a daemon', async () => {
    const dispatch = async (r: Request) => {
      expect(new URL(r.url).pathname).toBe(`${session}/start`);
      return new Response('not allowed', { status: 403 });
    };
    expect(await callSandbox(ctx(dispatch, 60_000), { session, base: null }, 'GET', '/file'))
      .toEqual({ status: 403, body: 'not allowed' });
  });

  test('a sandbox that stays not ready to the deadline answers with the actionable text, not the raw 503', async () => {
    const seen: string[] = [];
    const dispatch = async (r: Request) => {
      const url = new URL(r.url);
      seen.push(`${r.method} ${url.pathname}`);
      if (url.pathname.endsWith('/start')) return Response.json({ reason: 'runtime_updating', runtime_url: '/v1/p/ext1/8000' });
      return new Response('{"error":"sandbox not ready","retry":true}', { status: 503 });
    };
    const sandbox: Sandbox = { session: '/v1/projects/p/sessions/s', base: '/v1/p/ext1/8000' };
    // The budget ends 5 s before the deadline: attempt, wake, 2 s sleep, attempt, then the text.
    const r = await callSandbox(ctx(dispatch, 6_500), sandbox, 'GET', '/file');
    expect(r.status).toBe(504);
    expect(r.body).toBe('The sandbox is still starting (reason runtime_updating). Call again; it keeps booting.');
    expect(seen).toEqual(['GET /v1/p/ext1/8000/file', 'POST /v1/projects/p/sessions/s/start', 'GET /v1/p/ext1/8000/file']);
  });

  test('a resolved sandbox skips the session lookup: only the daemon call goes out', async () => {
    const seen: string[] = [];
    const dispatch = async (r: Request) => {
      seen.push(new URL(r.url).pathname);
      return new Response('{"ok":true}', { status: 200 });
    };
    const sandbox: Sandbox = { session: '/v1/projects/p/sessions/s', base: '/v1/p/ext1/8000' };
    for (let i = 0; i < 3; i++) await callSandbox(ctx(dispatch, 60_000), sandbox, 'POST', '/kortix/env-rpc', { body: {} });
    expect(seen).toEqual(Array(3).fill('/v1/p/ext1/8000/kortix/env-rpc'));
  });
});

describe('page', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
  test('limit cuts and names the offset that continues; the last page has no note', () => {
    expect(page(lines, 0, 3, 'lines')).toBe('line 0\nline 1\nline 2\n… 7 more lines; call again with offset=3');
    expect(page(lines, 8, 3, 'lines')).toBe('line 8\nline 9');
  });
  test('the character cap cuts on an item boundary', () => {
    const big = Array.from({ length: 5 }, () => 'x'.repeat(20_000));
    expect(page(big, 0, undefined, 'entries')).toEndWith('… 3 more entries; call again with offset=2');
  });
  test('an offset past the end says how many there are', () => {
    expect(page(lines, 10, undefined, 'lines')).toBe('Nothing at offset 10: 10 lines in all.');
  });
});
