/**
 * The `/call` response contract, beside the legacy fields:
 *   - every ok and error body names its `binding` and the `upstream_status`;
 *   - an ok body carries `output`, the payload without the binding's envelope,
 *     and `upstream_error` when the upstream reported a failure inside a 2xx
 *     (MCP `isError` / JSON-RPC error, GraphQL `errors` with no data);
 *   - a channel `{ok:false}` envelope on a 2xx answer is the tool's own result:
 *     HTTP 200 `tool_error`, not a server 5xx;
 *   - an upstream 429 or 503 keeps its status, with `Retry-After`; the upstream's
 *     other 4xx pass through (never 401: the caller's Kortix token is fine) and
 *     the upstream's 5xx answer as 503 (never 502/504: Cloudflare eats their bodies);
 *   - the upstream deadline answers `upstream_timeout` before any client gives up.
 * Fake deps, no database.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  type GatewayAction,
  type GatewayConnector,
  type GatewayDeps,
  callOutput,
  handleCall,
} from '../connectors/gateway';
import {
  type ConnectorPrincipal,
  type ConnectorRouterDeps,
  connectorErrorHttpStatus,
  createConnectorRouter,
} from '../connectors/router';
import type { ActionBinding } from '../connectors/types';

const CONNECTOR: GatewayConnector = {
  connectorId: 'conn-crm',
  slug: 'crm',
  provider: 'openapi',
  baseUrl: 'https://crm.example.test',
  auth: { type: 'none', in: 'header', name: null, prefix: null },
  hasAuth: false,
  credentialMode: 'shared',
  enabled: true,
};

function action(binding: ActionBinding): GatewayAction {
  return { path: 'crm.contacts.list', relPath: 'contacts.list', inputSchema: {}, risk: 'read', binding };
}

const OPENAPI = action({ kind: 'openapi', method: 'GET', path: '/contacts', server: 'https://crm.example.test' });

type Respond = (init: { signal?: AbortSignal }) => Promise<{ status: number; body: string; headers?: Record<string, string> }>;

function gatewayDeps(respond: Respond, overrides: Partial<GatewayDeps> = {}): GatewayDeps {
  return {
    loadConnectorBySlug: async () => CONNECTOR,
    loadAction: async () => OPENAPI,
    resolveCredential: async () => null,
    loadPolicies: async () => [],
    loadProjectPolicies: async () => [],
    loadDefaultMode: async () => 'allow_all',
    recordExecution: async () => null,
    fetchImpl: async (_url, init) => {
      const r = await respond(init);
      const headers = new Headers(r.headers ?? {});
      return { status: r.status, ok: r.status >= 200 && r.status < 300, text: async () => r.body, headers };
    },
    ...overrides,
  };
}

const INPUT = {
  projectId: 'proj-1',
  accountId: 'acct-1',
  subject: { userId: 'user-1', groupIds: [] },
  sessionId: null,
  connectorSlug: 'crm',
  actionPath: 'contacts.list',
  args: {},
};

describe('callOutput()', () => {
  test('composio: the result without the Composio envelope', () => {
    const data = { provider: 'composio', requestId: 'log-1', logId: 'log-1', sessionId: 's', result: { messages: [1] } };
    expect(callOutput('composio', data)).toEqual({ output: { messages: [1] } });
  });

  test('mcp: structuredContent first, then content', () => {
    const structured = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{}' }], structuredContent: { n: 2 } } };
    expect(callOutput('mcp', structured)).toEqual({ output: { n: 2 } });
    const content = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'hi' }] } };
    expect(callOutput('mcp', content)).toEqual({ output: [{ type: 'text', text: 'hi' }] });
  });

  test('mcp: isError names the tool text as upstream_error', () => {
    const data = { jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'no such issue' }] } };
    expect(callOutput('mcp', data)).toEqual({
      output: [{ type: 'text', text: 'no such issue' }],
      upstreamError: 'no such issue',
    });
  });

  test('mcp: a JSON-RPC error is an upstream_error with the secret redacted', () => {
    const data = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad token tok_secret' } };
    expect(callOutput('mcp', data, 'tok_secret')).toEqual({
      output: null,
      upstreamError: 'JSON-RPC -32602 bad token [REDACTED]',
    });
  });

  test('graphql: data.data; errors with no data → upstream_error; partial data stays clean', () => {
    expect(callOutput('graphql', { data: { issue: { id: 'i1' } } })).toEqual({ output: { issue: { id: 'i1' } } });
    expect(callOutput('graphql', { data: { issue: null }, errors: [{ message: 'Entity not found' }] })).toEqual({
      output: { issue: null },
      upstreamError: 'Entity not found',
    });
    expect(callOutput('graphql', { errors: [{ message: 'Syntax error' }] })).toEqual({
      output: null,
      upstreamError: 'Syntax error',
    });
    expect(callOutput('graphql', { data: { a: 1, b: null }, errors: [{ message: 'b failed' }] })).toEqual({
      output: { a: 1, b: null },
    });
  });

  test('openapi, http: data itself', () => {
    expect(callOutput('openapi', { id: 1 })).toEqual({ output: { id: 1 } });
    expect(callOutput('http', 'plain')).toEqual({ output: 'plain' });
  });
});

describe('handleCall() upstream status and deadline', () => {
  test('an ok call names its binding and upstream status', async () => {
    const res = await handleCall(gatewayDeps(async () => ({ status: 201, body: '{"id":"c1"}' })), INPUT);
    expect(res).toMatchObject({ status: 'ok', binding: 'openapi', upstreamStatus: 201, output: { id: 'c1' } });
  });

  test('upstream 429 with Retry-After → error with upstreamStatus 429 and retryAfterSeconds; reason unchanged', async () => {
    const res = await handleCall(
      gatewayDeps(async () => ({ status: 429, body: '{"message":"slow down"}', headers: { 'Retry-After': '2' } })),
      INPUT,
    );
    expect(res).toEqual({
      status: 'error',
      reason: 'upstream_429: {"message":"slow down"}',
      binding: 'openapi',
      upstreamStatus: 429,
      retryAfterSeconds: 2,
    });
  });

  test('Retry-After as an HTTP date → seconds from now', async () => {
    const at = new Date(Date.now() + 30_000).toUTCString();
    const res = await handleCall(
      gatewayDeps(async () => ({ status: 503, body: '', headers: { 'Retry-After': at } })),
      INPUT,
    );
    if (res.status !== 'error') throw new Error(`expected error, got ${res.status}`);
    expect(res.upstreamStatus).toBe(503);
    expect(res.retryAfterSeconds).toBeGreaterThanOrEqual(28);
    expect(res.retryAfterSeconds).toBeLessThanOrEqual(30);
  });

  test('every http-family upstream read carries the response size cap', async () => {
    let cap: number | undefined;
    await handleCall(
      gatewayDeps(async (init) => {
        cap = (init as { maxResponseBytes?: number }).maxResponseBytes;
        return { status: 200, body: '{}' };
      }),
      INPUT,
    );
    expect(cap).toBe(64 * 1024 * 1024);
  });

  test('a hung http upstream → upstream_timeout at the deadline, and the request is aborted', async () => {
    let aborted = false;
    const started = Date.now();
    const res = await handleCall(
      gatewayDeps(
        ({ signal }) =>
          new Promise((_, reject) => {
            signal?.addEventListener('abort', () => {
              aborted = true;
              reject(signal.reason);
            });
          }),
        { callTimeoutMs: 50 },
      ),
      INPUT,
    );
    expect(res.status).toBe('error');
    if (res.status !== 'error') return;
    expect(res.reason).toStartWith('upstream_timeout: crm.contacts.list did not answer within');
    expect(res.binding).toBe('openapi');
    expect(res.upstreamStatus).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborted).toBe(true);
  });

  test('a hung provider runner that ignores the signal still answers upstream_timeout', async () => {
    const res = await handleCall(
      gatewayDeps(async () => ({ status: 200, body: '{}' }), {
        callTimeoutMs: 50,
        loadConnectorBySlug: async () => ({
          ...CONNECTOR,
          provider: 'composio',
          hasAuth: true,
          connectionId: '00000000-0000-4000-8000-000000000001',
          connectionMetadata: { connected_account_id: 'ca_1' },
        }),
        loadAction: async () => action({ kind: 'composio', toolkit: 'crm', toolSlug: 'CRM_LIST' }),
        executeComposio: () => new Promise(() => {}),
      }),
      INPUT,
    );
    expect(res).toMatchObject({ status: 'error', binding: 'composio' });
    if (res.status === 'error') expect(res.reason).toStartWith('upstream_timeout: ');
  });
});

describe('connectorErrorHttpStatus()', () => {
  test('upstream 429 and 503 keep their status; computer states still win', () => {
    expect(connectorErrorHttpStatus('upstream_429', 429)).toBe(429);
    expect(connectorErrorHttpStatus('credential_rejected: stripe rejected the credential', 401)).toBe(424);
    expect(connectorErrorHttpStatus('upstream_503', 503)).toBe(503);
    expect(connectorErrorHttpStatus('computer_offline: x', 429)).toBe(409);
  });
  test('the upstream refused the request as sent: its 4xx passes through, 401 never does', () => {
    // A caller error (Composio classifies one as 400) must not read as a
    // Kortix server fault: 5xx invites a retry of args that can never succeed.
    expect(connectorErrorHttpStatus('upstream_400: {"error":"missing field"}', 400)).toBe(400);
    expect(connectorErrorHttpStatus('upstream_403: forbidden', 403)).toBe(403);
    // A 401 here is the CONNECTOR's credential, never the caller's token; the
    // SDK replays a 401 with a fresh token and invalidates the host's.
    expect(connectorErrorHttpStatus('upstream_401: invalid_auth', 401)).toBe(500);
  });
  test('the upstream itself failed: 503 (never 502/504 — Cloudflare replaces their bodies)', () => {
    expect(connectorErrorHttpStatus('upstream_500: boom', 500)).toBe(503);
    expect(connectorErrorHttpStatus('upstream_502: {"error":"bad gateway"}', 502)).toBe(503);
    expect(connectorErrorHttpStatus('upstream_522: <!doctype html>', 522)).toBe(503);
    expect(connectorErrorHttpStatus('composio_upstream_unavailable: Composio answered 502 with an HTML error page', 502)).toBe(503);
  });
  test('an edge block page keeps its 4xx: the tool never ran, so retrying is never right (KRTX-4722)', () => {
    // executeComposio now carries the edge's own 403 on the result, so the
    // route answers 403 and the SDK's retry hook (429/503 only) stands down.
    expect(
      connectorErrorHttpStatus(
        'composio_upstream_unavailable: Composio answered 403 with an HTML error page (page: Attention Required! | Cloudflare): the edge refused the call before it reached the provider, so the tool did not run — the same arguments will be refused again.',
        403,
      ),
    ).toBe(403);
  });
  test('no upstream answer (a thrown or timed-out call) stays a server 500', () => {
    expect(connectorErrorHttpStatus('upstream_timeout: x')).toBe(500);
    expect(connectorErrorHttpStatus('runner not wired')).toBe(500);
  });
});

describe('handleCall() path arguments', () => {
  // KRTX-4539: an empty path argument went out as an empty URL segment and the
  // provider answered a misleading 404 for the truncated URL (Stripe: 101
  // `GET /v1/payment_intents/` "Unrecognized request URL" calls in one burst).
  const fetches: string[] = [];
  const ARGS_ACTION = action({ kind: 'openapi', method: 'GET', path: '/intents/{intentId}', server: 'https://crm.example.test' });

  beforeEach(() => {
    fetches.length = 0;
  });

  const inputWithArgs = (args: Record<string, unknown>) => ({ ...INPUT, args });
  // Like gatewayDeps(), but the fake fetch records the URL it was asked for.
  const trackedDeps = (overrides: Partial<GatewayDeps> = {}) =>
    gatewayDeps(async () => { throw new Error('untracked fetch'); }, {
      fetchImpl: (async (url: string) => {
        fetches.push(new URL(url).pathname);
        return { status: 200, ok: true, text: async () => '{"id":"c1"}', headers: new Headers() };
      }),
      ...overrides,
    });

  test.each([
    ['empty string', { intentId: '' }],
    ['argument absent', {}],
    ['whitespace only', { intentId: '  ' }],
    ['null', { intentId: null }],
    // The builder renders String(value): [] → '', [''] → '' — these are
    // JSON arg values whose serialized path segment is empty.
    ['empty array', { intentId: [] }],
    ['array of one empty string', { intentId: [''] }],
    // URL normalization collapses exactly the segments `.` and `..` into a
    // parent path; longer dot runs are literal segments (control below).
    ['dot-only', { intentId: '.' }],
    ['parent-segment dots', { intentId: '..' }],
  ])('path argument that serializes to nothing usable (%s) → denied before the upstream, message names it', async (_case, args) => {
    const res = await handleCall(trackedDeps({ loadAction: async () => ARGS_ACTION }), inputWithArgs(args));
    expect(res).toMatchObject({ status: 'denied', reason: 'invalid_args' });
    if (res.status !== 'denied') return;
    expect(res.message).toContain('intentId');
    expect(fetches).toEqual([]);
  });

  test('a template with padding around the name reads the untrimmed capture the builder reads', async () => {
    // buildHttpRequest substitutes args[' intentId '] for `{ intentId }` — the
    // caller's un-padded key is invisible to it, so this renders an empty
    // segment just like a missing argument (review of KRTX-4539's fix).
    const deps = () =>
      trackedDeps({ loadAction: async () => action({ kind: 'openapi', method: 'GET', path: '/intents/{ intentId }', server: 'https://crm.example.test' }) });
    const res = await handleCall(deps(), inputWithArgs({ intentId: 'pi_1' }));
    expect(res).toMatchObject({ status: 'denied', reason: 'invalid_args' });
    if (res.status !== 'denied') return;
    expect(res.message).toContain('intentId');
    expect(fetches).toEqual([]);
  });

  test('a non-empty path argument still calls the upstream with the encoded value', async () => {
    const res = await handleCall(trackedDeps({ loadAction: async () => ARGS_ACTION }), inputWithArgs({ intentId: 'pi_1' }));
    expect(res).toMatchObject({ status: 'ok', output: { id: 'c1' } });
    expect(fetches).toEqual(['/intents/pi_1']);
  });

  test('a dot run URL normalization leaves alone (`...`) is a literal segment and goes through', async () => {
    // remove_dot_segments collapses exactly `.` and `..`; `...` is a literal
    // segment that cannot escape the configured path, so it is a valid
    // identifier and must reach the upstream (review of KRTX-4539's fix).
    const res = await handleCall(trackedDeps({ loadAction: async () => ARGS_ACTION }), inputWithArgs({ intentId: '...' }));
    expect(res).toMatchObject({ status: 'ok', output: { id: 'c1' } });
    expect(fetches).toEqual(['/intents/...']);
  });

  test('a dot value embedded in a rendered segment with literal text around it goes through', async () => {
    // `.` inside a `.json` route: the complete rendered segment is `..json`, a
    // literal segment URL normalization leaves alone — only a WHOLE segment of
    // `.` / `..` collapses (remove_dot_segments) (review of KRTX-4539's fix).
    const deps = () =>
      trackedDeps({ loadAction: async () => action({ kind: 'openapi', method: 'GET', path: '/files/{intentId}.json', server: 'https://crm.example.test' }) });
    const res = await handleCall(deps(), inputWithArgs({ intentId: '.' }));
    expect(res).toMatchObject({ status: 'ok', output: { id: 'c1' } });
    expect(fetches).toEqual(['/files/..json']);
  });

  test('a padded dot value renders unchanged and reaches the upstream as its encoded form', async () => {
    // `' . '` is not a dot segment: encodeURIComponent makes it `%20.%20`, a
    // literal segment URL normalization never collapses into `.` — denying it
    // would block a call the provider can answer (review of KRTX-4539's fix).
    const res = await handleCall(trackedDeps({ loadAction: async () => ARGS_ACTION }), inputWithArgs({ intentId: ' . ' }));
    expect(res).toMatchObject({ status: 'ok', output: { id: 'c1' } });
    expect(fetches).toEqual(['/intents/%20.%20']);
  });

  test('a padded two-dot value embedded in a rendered segment goes through', async () => {
    // Same class with the cycle-4 embedded shape: `' .. '` on a `.json` route
    // renders `%20..%20.json`, and only a WHOLE segment of `.` / `..`
    // collapses (remove_dot_segments) (review of KRTX-4539's fix).
    const deps = () =>
      trackedDeps({ loadAction: async () => action({ kind: 'openapi', method: 'GET', path: '/files/{intentId}.json', server: 'https://crm.example.test' }) });
    const res = await handleCall(deps(), inputWithArgs({ intentId: ' .. ' }));
    expect(res).toMatchObject({ status: 'ok', output: { id: 'c1' } });
    expect(fetches).toEqual(['/files/%20..%20.json']);
  });

  test('two placeholders: the first empty one is named; both filled go through', async () => {
    const deps = () => trackedDeps({ loadAction: async () => action({ kind: 'openapi', method: 'GET', path: '/a/{xId}/b/{yId}', server: 'https://crm.example.test' }) });
    const res = await handleCall(deps(), inputWithArgs({ xId: '1' }));
    expect(res).toMatchObject({ status: 'denied', reason: 'invalid_args' });
    if (res.status !== 'denied') return;
    expect(res.message).toContain('yId');
    expect(fetches).toEqual([]);

    const ok = await handleCall(deps(), inputWithArgs({ xId: '1', yId: '2' }));
    expect(ok.status).toBe('ok');
    expect(fetches).toEqual(['/a/1/b/2']);
  });
});

describe('POST /call wire contract', () => {
  // A complete typed `ConnectorRouterDeps`: every required authorizer and
  // service present, no assertion to hide a missing one. The /call tests drive
  // `resolveProjectPrincipal` + `makeGatewayDeps`; the admin authorizers answer
  // null and the catalog/flag services answer empty, so a stray request on the
  // other routes fails closed instead of passing on an undefined dep.
  function routerDeps(respond: Respond, gatewayOverrides: Partial<GatewayDeps> = {}): ConnectorRouterDeps {
    const principal: ConnectorPrincipal = {
      userId: 'user-1',
      accountId: 'acct-1',
      projectId: 'proj-1',
      sessionId: null,
      subject: { userId: 'user-1', groupIds: [] },
    };
    return {
      resolvePrincipal: async () => principal,
      resolveProjectPrincipal: async () => principal,
      resolveAdmin: async () => null,
      makeGatewayDeps: () => gatewayDeps(respond, gatewayOverrides),
      listCatalog: async () => [],
      featureFlagEnabled: async () => false,
      listConnectors: async () => [],
      syncConnectors: async () => ({ synced: 0, errors: [] }),
    };
  }
  const router = (respond: Respond, overrides: Partial<GatewayDeps> = {}) => createConnectorRouter(routerDeps(respond, overrides));
  const post = (app: ReturnType<typeof router>) =>
    app.fetch(
      new Request('http://x/projects/proj-1/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'crm', action: 'contacts.list', args: {} }),
      }),
    );

  test('a Composio Kortix attachment is a caller error and never sends without the file', async () => {
    let executions = 0;
    const app = router(async () => { throw new Error('unexpected HTTP call'); }, {
      loadConnectorBySlug: async () => ({ ...CONNECTOR, provider: 'composio', connectionId: 'connection-test' }),
      loadAction: async () => action({ kind: 'composio', toolkit: 'gmail', toolSlug: 'GMAIL_SEND_EMAIL' }),
      executeComposio: async () => { executions++; return { ok: true, status: 200, data: {} }; },
    });
    for (const args of [
      { file: { $kortix_attachment: 'attachment-test' } },
      { attachments: [{ content: { $kortix_attachment: 'attachment-test' } }] },
    ]) {
      const res = await app.fetch(new Request('http://x/projects/proj-1/call', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'crm', action: 'contacts.list', args }),
      }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toContain('Use a connector that supports Kortix attachments');
      expect(body.message).toContain('Do not make a private file public or send the message without its file');
      expect(body).toMatchObject({
        ok: false, status: 'denied', reason: 'invalid_args',
        message: expect.stringContaining('connector_attachments_unsupported'),
      });
    }
    expect(executions).toBe(0);
  });

  test('200 carries binding and upstream_status beside data; output only when it differs from data', async () => {
    // openapi `output` is `data` itself: sending both doubled every response body.
    const res = await post(router(async () => ({ status: 200, body: '{"items":[1]}' })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      data: { items: [1] },
      risk: 'read',
      binding: 'openapi',
      upstream_status: 200,
    });
  });

  test('a tool that reports an error inside a 2xx → HTTP 200, ok: false, status tool_error, error = its text', async () => {
    // The call reached the tool, so the status stays 200; ok: false says the tool did not do its job.
    const res = await post(
      router(async () => ({ status: 200, body: '{"errors":[{"message":"Entity not found"}]}' }), {
        loadAction: async () => action({ kind: 'graphql', operation: 'query', field: 'issue' }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: false,
      status: 'tool_error',
      error: 'Entity not found',
      upstream_error: 'Entity not found',
      binding: 'graphql',
      upstream_status: 200,
    });
  });

  test('200 from a GraphQL binding carries the unwrapped output', async () => {
    const res = await post(
      router(async () => ({ status: 200, body: '{"data":{"issue":{"id":"i1"}}}' }), {
        loadAction: async () => action({ kind: 'graphql', operation: 'query', field: 'issue' }),
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.data).toEqual({ data: { issue: { id: 'i1' } } });
    expect(body.output).toEqual({ issue: { id: 'i1' } });
  });

  test('upstream 429 → HTTP 429, Retry-After header, retry_after_seconds, reason unchanged', async () => {
    const res = await post(
      router(async () => ({ status: 429, body: '{"message":"slow down"}', headers: { 'Retry-After': '2' } })),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(await res.json()).toEqual({
      ok: false,
      status: 'error',
      reason: 'upstream_429: {"message":"slow down"}',
      binding: 'openapi',
      upstream_status: 429,
      retry_after_seconds: 2,
    });
  });

  test('upstream 400 (the caller\'s args) → HTTP 400 with the upstream reason, not a 5xx', async () => {
    const res = await post(router(async () => ({ status: 400, body: '{"error":"bad args"}' })));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      ok: false,
      status: 'error',
      reason: 'upstream_400: {"error":"bad args"}',
      binding: 'openapi',
      upstream_status: 400,
    });
  });

  test('upstream 502 → HTTP 503, the body intact (Cloudflare eats a 502 body)', async () => {
    const res = await post(router(async () => ({ status: 502, body: 'edge block page' })));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      status: 'error',
      reason: 'edge block page',
      binding: 'openapi',
      upstream_status: 502,
    });
  });

  test('a channel {ok:false} envelope on a 2xx answer → HTTP 200 tool_error, not a server 5xx', async () => {
    // Slack answers 200 `{ok:false,error}` when the thread/channel does not
    // exist or the app cannot see it: the tool ran and reported a domain
    // result. A 5xx pages it as a server fault and invites retries of a state
    // that will not change (KRTX-4614: 6 of 8 5xx in the route's first hour).
    const app = router(async () => ({ status: 200, body: '{"ok":false,"error":"thread_not_found"}' }), {
      loadConnectorBySlug: async () => ({
        connectorId: 'conn-slack-channel',
        slug: 'slack_channel',
        provider: 'channel',
        platform: 'slack',
        baseUrl: 'https://slack.com/api',
        auth: { type: 'bearer', in: 'header', name: null, prefix: null },
        hasAuth: true,
        credentialMode: 'shared',
        enabled: true,
      }),
      loadAction: async () =>
        action({ kind: 'http', method: 'POST', path: '/chat.postMessage' }),
      resolveCredential: async () => 'xoxb-install-token',
    });
    const res = await app.fetch(
      new Request('http://x/projects/proj-1/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'slack_channel', action: 'send_message', args: { channel: 'C123', text: 'hi' } }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: false,
      status: 'tool_error',
      error: 'upstream_200: {"ok":false,"error":"thread_not_found"}',
      binding: 'http',
      upstream_status: 200,
      upstream_error: 'upstream_200: {"ok":false,"error":"thread_not_found"}',
    });
  });

  test('a credential failure before any upstream call → HTTP 500 with binding and upstream_status null', async () => {
    // Native OAuth2 client credentials mint a token per call. A failed mint
    // never reaches the upstream, so the body names no binding and no status.
    let upstreamCalls = 0;
    const res = await post(
      router(
        async () => {
          upstreamCalls += 1;
          return { status: 200, body: '{}' };
        },
        {
          loadConnectorBySlug: async () => ({
            ...CONNECTOR,
            auth: { type: 'bearer', in: 'header', name: 'Authorization', prefix: 'Bearer' },
            hasAuth: true,
          }),
          resolveCredential: async () => {
            throw new Error('OAuth2 token request failed (503): temporarily_unavailable');
          },
        },
      ),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      ok: false,
      status: 'error',
      reason: 'OAuth2 token request failed (503): temporarily_unavailable',
      binding: null,
      upstream_status: null,
    });
    expect(upstreamCalls).toBe(0);
  });

  test('upstream 500 → HTTP 503 (the upstream failed, not Kortix), reason unchanged', async () => {
    const res = await post(router(async () => ({ status: 500, body: 'boom' })));
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(await res.json()).toEqual({
      ok: false,
      status: 'error',
      reason: 'boom',
      binding: 'openapi',
      upstream_status: 500,
    });
  });
});
