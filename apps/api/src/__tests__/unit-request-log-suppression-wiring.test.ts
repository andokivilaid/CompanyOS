/**
 * The request-log suppression is wired through the REAL middleware chain: the
 * post-request logger reads `X-Kortix-Proxy-Hop` off the response the sandbox
 * proxy built and hands it to `shouldSuppressRequestLog`
 * (lib/request-log-level.ts). A designed boot-window answer
 * (`daemon` 503 on a proxied GET, KRTX-397) must produce NO `Request completed:`
 * line, while the classes that stay logged — a give-up 502, an unattributed
 * passthrough, a mutation — must still emit theirs at WARN.
 *
 * This drives the REAL global middleware chain (`installHttpMiddleware`) on a
 * bare app — the wiring under test is the inline post-request logger, which is
 * not exported. The single request context is opened around `app.fetch`
 * exactly as the server edge does (unit-slow-request-stage-log.test.ts). The
 * shipped log line is captured at the Better Stack seam
 * (unit-logger-context.test.ts), because lib/logger writes its WARN level
 * through the module-bound original console.warn that a test cannot re-hook.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';

type LogCall = { level: string; message: string; fields?: Record<string, unknown> };
const logCalls: LogCall[] = [];

// lib/logger ships every level through Logtail; capture there — its WARN level
// goes to the module-bound original console.warn, invisible to a console hook.
mock.module('@logtail/node', () => ({
  Logtail: class {
    constructor(_token: string, _options: Record<string, unknown>) {}
    debug(message: string) {
      logCalls.push({ level: 'debug', message });
    }
    info(message: string, fields: Record<string, unknown>) {
      logCalls.push({ level: 'info', message, fields });
    }
    warn(message: string, fields: Record<string, unknown>) {
      logCalls.push({ level: 'warn', message, fields });
    }
    error(message: string) {
      logCalls.push({ level: 'error', message });
    }
    async flush() {}
  },
}));

process.env.BETTERSTACK_API_LOG_TOKEN = 'log-token-test';
process.env.BETTERSTACK_API_LOG_HOST = 'logs.example.test';

// The middleware chain mounts the audit boundary, whose synchronous test-env
// write needs a database this unit test does not own. Stub it: the boundary's
// behavior is covered by the audit suites; this test needs only the chain.
// Imported after the Logtail stub and the log token: its import graph reaches
// lib/logger (through shared/db), which reads both once, when it loads.
const realAudit = await import('../middleware/audit');
mock.module('../middleware/audit', () => ({
  ...realAudit,
  auditApiRequest: async (_c: unknown, next: () => Promise<unknown>) => next(),
}));

const PROXIED_GET = '/v1/p/ext-1/8000/lsp/diagnostics';

async function instrumentedApp() {
  const { installHttpMiddleware } = await import('../http-middleware');
  const app = new OpenAPIHono();
  installHttpMiddleware(app);
  return app;
}

async function completedLines(reply: {
  status: 502 | 503;
  hop: string | null;
  upstreamStatus: number | null;
  method?: string;
  path?: string;
}): Promise<{ level: string; message: string; status: number }[]> {
  const { runWithContext } = await import('../lib/request-context');

  const app = await instrumentedApp();
  app.on(['GET', 'POST'], '/v1/p/:a/:b/*', (c) => {
    if (reply.hop) c.header('X-Kortix-Proxy-Hop', reply.hop);
    if (reply.upstreamStatus !== null) c.header('X-Kortix-Upstream-Status', String(reply.upstreamStatus));
    return c.json({ error: 'upstream answered' }, reply.status);
  });
  const env = {
    fetch: (request: Request): Promise<Response> =>
      runWithContext(request.method, new URL(request.url).pathname, () =>
        app.fetch(request),
      ) as Promise<Response>,
  };
  const method = reply.method ?? 'GET';
  const res = await env.fetch(new Request(`http://local${reply.path ?? PROXIED_GET}`, { method }));
  const logged = logCalls.filter((call) => call.message.includes('Request completed:'));
  return logged.map((call) => ({ ...call, status: res.status }));
}

describe('the middleware suppresses the designed boot-window log line', () => {
  beforeEach(() => {
    logCalls.length = 0;
  });

  test('a daemon 503 on a proxied GET emits no Request completed line (KRTX-397)', async () => {
    // The shape the not-ready passthrough leaves the proxy with: hop `daemon`,
    // the daemon's own 503 as the upstream status.
    const lines = await completedLines({ status: 503, hop: 'daemon', upstreamStatus: 503 });
    expect(lines).toEqual([]);
  });

  test('a give-up 502 still logs at WARN (KRTX-397)', async () => {
    // http-middleware.ts rewrites every 502 to a wire 503 (Cloudflare would
    // otherwise eat the body) with the honest 502 in the upstream-status
    // header — but the post-request logger runs BEFORE that rewriter, so the
    // line carries the internal 502. Either way: an outage signal, and it
    // must survive the suppression.
    const lines = await completedLines({ status: 502, hop: 'daemon', upstreamStatus: 502 });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe('warn');
    expect(lines[0]!.message).toContain(' 502 ');
    // The wire response is the rewritten 503, untouched by any of this.
    expect(lines[0]!.status).toBe(503);
    expect(logCalls.find(call => call.message.startsWith('Request completed:'))?.fields).toMatchObject({
      event: 'http_request_completed', http_route: '/v1/p/:a/:b/*', http_status: 503, status: 502,
    });
  });

  test('early refusal, overlapping routes and misses use bounded endpoint labels', async () => {
    const app = await instrumentedApp();
    app.use('/restricted/*', async (c, next) => {
      if (!c.req.header('authorization')) return c.text('no', 401);
      await next();
    });
    app.get('/restricted/:id', c => c.text('private'));
    app.get('/logs/facets', c => c.text('facets'));
    app.get('/logs/:id', c => c.text('one'));
    for (const [path, route, status] of [
      ['/restricted/private-id', '/restricted/:id', 401],
      ['/logs/facets', '/logs/facets', 200],
      ['/logs/a', '/logs/:id', 200],
      ['/missing/private-id', '__unmatched__', 404],
    ] as const) {
      logCalls.length = 0;
      expect((await app.request(path)).status).toBe(status);
      const completed = logCalls.filter(call => call.message.startsWith('Request completed:'));
      expect(completed).toHaveLength(1);
      expect(completed[0]?.fields).toMatchObject({ http_route: route, http_status: status });
    }
  });

  test('distinguishes wildcard middleware from an ALL handler, including configured buckets', async () => {
    const app = await instrumentedApp();
    const prefix = '/internal/managed-pi/:externalId';
    app.use(`${prefix}/*`, async (c, next) => {
      if (!c.req.header('authorization')) return c.text('no', 401);
      await next();
    });
    app.get(`${prefix}/kortix/health`, c => c.text('ok'));
    app.all(`${prefix}/*`, c => c.text('unknown', 501));
    app.all('/fixture-store/*', c => c.text('ok'));
    for (const [path, route, status] of [
      ['/internal/managed-pi/private-id/kortix/health', `${prefix}/kortix/health`, 401],
      ['/fixture-store/private-id', '/fixture-store/*', 200],
    ] as const) {
      logCalls.length = 0;
      expect((await app.request(path)).status).toBe(status);
      const events = logCalls.filter(call => call.fields?.event === 'http_request_completed');
      expect(events).toHaveLength(1);
      expect(events[0]?.fields).toMatchObject({ http_route: route, http_status: status });
    }
  });

  test('a response that fails while it is compressed is logged with the status the client gets', async () => {
    const { installHttpErrors } = await import('../http-errors');
    const { runWithContext, getRequestContext } = await import('../lib/request-context');
    const app = await instrumentedApp();
    installHttpErrors(app);
    const broken = () => new Response(new ReadableStream({ pull() { throw new Error('body failed'); } }), { headers: { 'content-type': 'text/plain' } });
    app.get('/report/:id', broken);
    // A healthy probe is not logged; one the client sees fail is.
    app.get('/health', broken);
    for (const [path, route] of [['/report/private-id', '/report/:id'], ['/health', '/health']] as const) {
      logCalls.length = 0;
      let requestId: string | undefined;
      const response = await runWithContext('GET', path, () => {
        requestId = getRequestContext()?.requestId;
        return app.fetch(new Request(`http://local${path}`, { headers: { 'accept-encoding': 'gzip' } }));
      });
      expect(response.status).toBe(500);
      const events = logCalls.filter(call => call.fields?.event === 'http_request_completed');
      expect(events).toHaveLength(1);
      expect(events[0]?.level).toBe('warn');
      expect(events[0]?.message).toContain(' 200 ');
      // Still the request's own context, though written outside it.
      expect(events[0]?.fields).toMatchObject({ http_route: route, http_status: 500, status: 200, requestId });
    }
  });

  test('a rejected body gets exactly one templated 413 even before the regular logger', async () => {
    const { config } = await import('../config');
    const app = await instrumentedApp();
    let ran = false;
    app.post('/items/:itemId', c => { ran = true; return c.text('unexpected'); });
    const response = await app.request('/items/private-id', {
      method: 'POST', headers: { 'content-length': String(config.KORTIX_MAX_REQUEST_BODY_BYTES + 1) },
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'payload_too_large' });
    expect(ran).toBe(false);
    const events = logCalls.filter(call => call.fields?.event === 'http_request_completed');
    expect(events).toHaveLength(1);
    expect(events[0]?.fields).toMatchObject({ method: 'POST', http_route: '/items/:itemId', http_status: 413, duration: expect.any(Number) });
    expect(events[0]?.message).not.toContain('private-id');
  });

  test('only actual probes suppress a success; metrics still see every probe and preflight', async () => {
    const { renderMetrics } = await import('../lib/metrics');
    const app = await instrumentedApp();
    app.get('/health/live', c => c.text('ok'));
    app.get('/health/ready', c => c.text('unavailable', 503));
    app.get('/service/:id/health/live', c => c.text('ok'));
    app.options('/preflight/:id', c => c.text('unexpected'));
    for (const [method, path, route, status, logged] of [
      ['GET', '/health/live', '/health/live', 200, false],
      ['GET', '/health/ready', '/health/ready', 503, true],
      ['GET', '/service/private-id/health/live', '/service/:id/health/live', 200, true],
      ['OPTIONS', '/preflight/private-id', '/preflight/:id', 204, false],
    ] as const) {
      logCalls.length = 0;
      const probe = path === '/health/live' || path === '/health/ready';
      const metric = `${probe ? 'http_probe_requests_total' : 'http_requests_total'}{method="${method}",route="${route}",status="${status}"}`;
      const count = () => Number(renderMetrics().split('\n').find(line => line.startsWith(metric))?.split(' ').at(-1) ?? 0);
      const before = count();
      expect((await app.request(path, { method })).status).toBe(status);
      expect(count()).toBe(before + 1);
      if (probe) {
        expect(renderMetrics()).toContain(`http_probe_duration_seconds_count{method="GET",route="${route}"}`);
        expect(renderMetrics()).not.toContain(`http_requests_total{method="GET",route="${route}"`);
      }
      const events = logCalls.filter(call => call.fields?.event === 'http_request_completed');
      expect(events).toHaveLength(logged ? 1 : 0);
      if (logged) expect(events[0]?.fields).toMatchObject({ http_route: route, http_status: status });
    }
    expect(renderMetrics()).not.toContain('private-id');
  });

  test('a compression failure stamps the final wire status without changing legacy fields', async () => {
    const { installHttpErrors } = await import('../http-errors');
    const { renderMetrics } = await import('../lib/metrics');
    const app = await instrumentedApp();
    installHttpErrors(app);
    app.get('/compression/:id', () => new Response(new ReadableStream({
      pull() { throw new Error('fixture compression read failure'); },
    }), { headers: { 'content-type': 'text/plain' } }));
    const server = Bun.serve({ port: 0, fetch: app.fetch });
    try {
      const response = await fetch(`http://localhost:${server.port}/compression/fixture`, {
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(response.status).toBe(500);
      await response.text();
      const events = logCalls.filter(call => call.fields?.event === 'http_request_completed');
      expect(events).toHaveLength(1);
      expect(events[0]?.fields).toMatchObject({ http_route: '/compression/:id', http_status: 500, status: 200 });
      expect(events[0]?.message).toContain(' 200 ');
      expect(renderMetrics()).toContain('http_requests_total{method="GET",route="/compression/:id",status="500"} 1');
    } finally {
      server.stop(true);
    }
  });

  test('a metrics scrape keeps its completion line and stays out of the request count', async () => {
    const { renderMetrics } = await import('../lib/metrics');
    const app = await instrumentedApp();
    app.get('/metrics', c => c.text('unauthorized', 401));
    expect((await app.request('/metrics')).status).toBe(401);
    const events = logCalls.filter(call => call.fields?.event === 'http_request_completed');
    expect(events).toHaveLength(1);
    expect(events[0]?.fields).toMatchObject({ http_route: '/metrics', http_status: 401, status: 401 });
    expect(renderMetrics()).not.toContain('route="/metrics"');
  });

  test('an unattributed 503 still logs at WARN', async () => {
    const lines = await completedLines({ status: 503, hop: null, upstreamStatus: null });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe('warn');
    expect(lines[0]!.message).toContain(' 503 ');
  });

  test('a mutation through the boot window still logs, daemon hop included', async () => {
    const lines = await completedLines({
      status: 503,
      hop: 'daemon',
      upstreamStatus: 503,
      method: 'POST',
      path: '/v1/p/ext-1/8000/log',
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe('warn');
  });
});
