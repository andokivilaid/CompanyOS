import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import {
  PROXY_HOP_HEADER,
  PROXY_UPSTREAM_STATUS_HEADER,
} from '../sandbox-proxy/proxy-hop';
import { portUnreachableResponse } from '../sandbox-proxy/routes/preview';
import { createCorsMiddleware, trustedWebOrigins, webAppFrameAncestors } from './cors';

describe('createCorsMiddleware', () => {
  test.each(['session-costs', 'cost-by-project'])(
    'exposes the %s CSV row cap to a cross-origin browser',
    async (route) => {
      const app = new Hono();
      app.use('*', createCorsMiddleware({ internalEnvironment: 'prod', extraOrigins: [] }));
      app.get(`/v1/usage/${route}`, (context) => {
        context.header('x-kortix-row-cap', '10000');
        return context.body('cost\n1\n', 200, { 'Content-Type': 'text/csv' });
      });

      const response = await app.request(`/v1/usage/${route}?format=csv`, {
        headers: { Origin: 'https://kortix.com' },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('https://kortix.com');
      expect(response.headers.get('x-kortix-row-cap')).toBe('10000');
      const exposed = response.headers.get('access-control-expose-headers')
        ?.toLowerCase().split(',').map((name) => name.trim());
      expect(exposed).toContain('x-kortix-row-cap');
    },
  );

  test('an allowed origin receives a cacheable authenticated preflight response', async () => {
    const app = new Hono();
    app.use(
      '*',
      createCorsMiddleware({
        internalEnvironment: 'prod',
        extraOrigins: [],
      }),
    );
    app.get('/v1/read', (context) => context.json({ ok: true }));

    const response = await app.request('/v1/read', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://kortix.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers':
          'authorization,content-type,last-event-id,x-kortix-client',
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://kortix.com');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'last-event-id',
    );
    expect(response.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'x-kortix-client',
    );
    expect(response.headers.get('access-control-max-age')).toBe('600');
  });

  // The act-as grant travels in a custom header, and a custom header missing
  // from the preflight allowlist is dropped BY THE BROWSER — the request then
  // runs as the operator's own account with the banner still up. Pin it.
  test('the impersonation and admin-bypass headers survive a preflight', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'prod', extraOrigins: [] }));
    app.get('/v1/read', (context) => context.json({ ok: true }));

    const response = await app.request('/v1/read', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://kortix.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,x-kortix-impersonate',
      },
    });

    const allowed = response.headers.get('access-control-allow-headers')?.toLowerCase() ?? '';
    expect(allowed).toContain('x-kortix-impersonate');
    expect(allowed).toContain('x-kortix-admin-bypass');
  });

  // The SDK sends `X-Kortix-Client-Version` on every request. A browser
  // refuses a cross-origin request whose preflight does not allow each
  // custom header it carries, so a missing entry breaks every web request.
  test('the client surface and version headers survive a preflight', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'prod', extraOrigins: [] }));
    app.get('/v1/read', (context) => context.json({ ok: true }));

    const response = await app.request('/v1/read', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://kortix.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,x-kortix-client,x-kortix-client-version',
      },
    });

    const allowed = (response.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase()
      .split(',')
      .map((name) => name.trim());
    expect(allowed).toContain('x-kortix-client');
    expect(allowed).toContain('x-kortix-client-version');
  });

  // The proxy attributes a failure with `X-Kortix-Proxy-Hop`, and the health
  // probe that reads it is ALWAYS cross-origin (dev.kortix.com →
  // dev-api.kortix.com). A response header the browser does not expose is
  // invisible to JS, so the probe reads null and is back to guessing.
  //
  // `portUnreachableResponse` sets `Access-Control-Expose-Headers` itself, but
  // this middleware is mounted on the SAME app (`index.ts` `app.use('*', …)`)
  // and Hono's `Context.res` setter copies the middleware's headers onto the
  // handler's response with `.set()` — the middleware value WINS. The only
  // place that makes the header readable in the deployed app is this list, so
  // the test drives the real middleware over the real handler.
  test('the proxy-hop headers are exposed to a cross-origin probe through the mounted middleware', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'dev', extraOrigins: [] }));
    app.get('/v1/p/box/8000/kortix/health', () =>
      portUnreachableResponse({
        port: 8000,
        status: 502,
        origin: 'https://dev.kortix.com',
        incomingHeaders: new Headers({ accept: 'application/json' }),
        reason: 'sandbox upstream unreachable',
        hop: 'daemon',
        upstreamStatus: 502,
      }),
    );

    const response = await app.request('/v1/p/box/8000/kortix/health', {
      headers: { Origin: 'https://dev.kortix.com', accept: 'application/json' },
    });

    const exposed = response.headers.get('access-control-expose-headers')?.toLowerCase() ?? '';
    expect(exposed).toContain(PROXY_HOP_HEADER.toLowerCase());
    expect(exposed).toContain(PROXY_UPSTREAM_STATUS_HEADER.toLowerCase());
    expect(response.headers.get(PROXY_HOP_HEADER)).toBe('daemon');
  });

  // The daemon stamps structured boot progress on every 503 via
  // `X-Kortix-Boot-Phase` (proxy.ts:313, `bootPhaseLabel`) -- the one
  // structured readiness field that survives the sandbox-proxy hop. A
  // response header absent from Access-Control-Expose-Headers is invisible
  // to browser JS, the exact failure mode already fixed above for
  // X-Kortix-Proxy-Hop and X-Kortix-Upstream-Status. Drive the real
  // middleware over a real response and prove the browser can read it.
  test('the boot-phase header is exposed to a cross-origin caller', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'dev', extraOrigins: [] }));
    app.get('/v1/p/box/8000/kortix/health', (context) => {
      context.header('X-Kortix-Boot-Phase', 'installing-deps');
      return context.json({ ok: false }, 503);
    });

    const response = await app.request('/v1/p/box/8000/kortix/health', {
      headers: { Origin: 'https://dev.kortix.com' },
    });

    const exposed = response.headers.get('access-control-expose-headers')?.toLowerCase() ?? '';
    expect(exposed).toContain('x-kortix-boot-phase');
    expect(response.headers.get('X-Kortix-Boot-Phase')).toBe('installing-deps');
  });

  // A streamed file preview reloads when the daemon's `ETag` for the file
  // changes (KRTX-5752). `ETag` is not a CORS-safelisted response header, so
  // the cross-origin HEAD that reads it would see null without this.
  test('the ETag of a proxied file is exposed to a cross-origin caller', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'dev', extraOrigins: [] }));
    app.on(['GET', 'HEAD'], '/v1/p/box/8000/file/raw', (context) => {
      context.header('ETag', 'W/"7-42-1797131820123.45"');
      return context.body(null, 200);
    });

    const response = await app.request('/v1/p/box/8000/file/raw', {
      method: 'HEAD',
      headers: { Origin: 'https://dev.kortix.com' },
    });

    const exposed = response.headers.get('access-control-expose-headers')?.toLowerCase() ?? '';
    expect(exposed.split(',').map((name) => name.trim())).toContain('etag');
    expect(response.headers.get('ETag')).toBe('W/"7-42-1797131820123.45"');
  });

  // Exposing `ETag` hands the web drive editor the version it saves on: its save
  // then sends `If-Match`, which is not CORS-safelisted. Without it in the
  // allowed headers the preflight fails and every conditional save throws
  // "Failed to fetch" before it reaches the route (KRTX-5752).
  test('a cross-origin read-then-save may send the read ETag back as If-Match', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'dev', extraOrigins: [] }));
    const route = '/v1/projects/p/drives/d/files/content';
    app.get(route, (context) => context.body('v1', 200, { ETag: '"v1"' }));
    app.put(route, (context) => context.json({ ifMatch: context.req.header('if-match') ?? null }));
    const origin = 'https://dev.kortix.com';

    const read = await app.request(route, { headers: { Origin: origin } });
    const exposed = read.headers.get('access-control-expose-headers')?.toLowerCase().split(',').map((name) => name.trim());
    expect(exposed).toContain('etag');
    const version = read.headers.get('ETag') ?? '';

    const preflight = await app.request(route, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'authorization,content-type,if-match',
      },
    });
    const allowed = preflight.headers.get('access-control-allow-headers')?.toLowerCase().split(',').map((name) => name.trim());
    expect(allowed).toContain('if-match');

    const save = await app.request(route, { method: 'PUT', headers: { Origin: origin, 'If-Match': version }, body: 'v2' });
    expect(await save.json()).toEqual({ ifMatch: '"v1"' });
  });

  test('an unknown production origin receives no CORS authorization', async () => {
    const app = new Hono();
    app.use(
      '*',
      createCorsMiddleware({
        internalEnvironment: 'prod',
        extraOrigins: [],
      }),
    );
    app.get('/v1/read', (context) => context.json({ ok: true }));

    const response = await app.request('/v1/read', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://unknown.example',
        'Access-Control-Request-Method': 'GET',
      },
    });

    expect(response.headers.has('access-control-allow-origin')).toBe(false);
  });

  test('a configured origin and a preview origin follow their environment gates', async () => {
    const app = new Hono();
    app.use(
      '*',
      createCorsMiddleware({
        internalEnvironment: 'preview',
        extraOrigins: ['https://customer.example'],
      }),
    );
    app.get('/v1/read', (context) => context.json({ ok: true }));

    const configured = await app.request('/v1/read', {
      headers: { Origin: 'https://customer.example' },
    });
    const preview = await app.request('/v1/read', {
      headers: { Origin: 'https://change-123.preview.kortix.com' },
    });

    expect(configured.headers.get('access-control-allow-origin')).toBe('https://customer.example');
    expect(preview.headers.get('access-control-allow-origin')).toBe(
      'https://change-123.preview.kortix.com',
    );
  });

  test('a browser MCP client may send Mcp-Protocol-Version and Mcp-Session-Id', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'prod', extraOrigins: [] }));
    app.post('/v1/mcp', (context) => context.json({ ok: true }));
    const response = await app.request('/v1/mcp', {
      method: 'OPTIONS',
      headers: { Origin: 'https://kortix.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,mcp-protocol-version,mcp-session-id' },
    });
    const allowed = response.headers.get('access-control-allow-headers')?.toLowerCase() ?? '';
    expect(allowed).toContain('mcp-protocol-version');
    expect(allowed).toContain('mcp-session-id');
  });

  // `new.kortix.com` is a dangling CNAME (unclaimed hosting deployment): whoever claims it
  // would otherwise get credentialed CORS access to the API and may frame the web app.
  test('a dangling subdomain is not a trusted web origin', async () => {
    const app = new Hono();
    app.use('*', createCorsMiddleware({ internalEnvironment: 'prod', extraOrigins: [] }));
    app.get('/v1/read', (context) => context.json({ ok: true }));

    const response = await app.request('/v1/read', {
      method: 'OPTIONS',
      headers: { Origin: 'https://new.kortix.com', 'Access-Control-Request-Method': 'GET' },
    });

    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(trustedWebOrigins([]).has('https://new.kortix.com')).toBe(false);
    expect(webAppFrameAncestors({ internalEnvironment: 'prod', extraOrigins: [] })).not.toContain(
      'new.kortix.com',
    );
  });
});
