import { describe, expect, test } from 'bun:test';

process.env.INTERNAL_KORTIX_ENV = 'dev';
process.env.SUPABASE_URL = 'http://supabase.test';

const { cloudflareDomainEdge, customHostnameState, DomainEdgeError } = await import('./domain-edge');

/**
 * The part of the Cloudflare API the edge uses, in memory: one zone shared by
 * every environment, with its custom hostnames and Worker routes.
 */
function fakeCloudflare() {
  const hostnames = new Map<string, { id: string; hostname: string; status: string; ssl: { status: string } }>();
  const routes = new Map<string, { id: string; pattern: string; script: string }>();
  const calls: string[] = [];
  const state = { refuseRoutes: false };
  let next = 1;
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const fail = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }], result: null }, { status });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace('/client/v4/zones/zone-1', '');
    calls.push(`${method} ${path}`);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-1');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (path === '/custom_hostnames' && method === 'GET') {
      return ok([...hostnames.values()].filter((entry) => entry.hostname === url.searchParams.get('hostname')));
    }
    if (path === '/custom_hostnames' && method === 'POST') {
      if ([...hostnames.values()].some((entry) => entry.hostname === body.hostname)) return fail(409, 1406, 'Duplicate custom hostname found.');
      const created = { id: `ch-${next++}`, hostname: body.hostname, status: 'pending', ssl: { status: 'initializing' } };
      hostnames.set(created.id, created);
      return ok(created);
    }
    const one = /^\/custom_hostnames\/(.+)$/.exec(path);
    if (one) {
      const entry = hostnames.get(one[1]!);
      if (!entry) return fail(404, 1436, 'Custom hostname not found.');
      if (method === 'DELETE') hostnames.delete(entry.id);
      if (method === 'PATCH') entry.ssl.status = 'pending_validation';
      return ok(entry);
    }
    if (path === '/workers/routes' && method === 'GET') return ok([...routes.values()]);
    if (path === '/workers/routes' && method === 'POST') {
      if (state.refuseRoutes) return fail(400, 10021, 'The zone has no Worker routes left.');
      const created = { id: `r-${next++}`, pattern: body.pattern, script: body.script };
      routes.set(created.id, created);
      return ok(created);
    }
    const route = /^\/workers\/routes\/(.+)$/.exec(path);
    if (route && method === 'DELETE') {
      routes.delete(route[1]!);
      return ok({ id: route[1] });
    }
    return fail(404, 7003, `no route for ${method} ${path}`);
  }) as typeof fetch;
  const edge = (environment: string) =>
    cloudflareDomainEdge({ apiToken: 'token-1', zoneId: 'zone-1', worker: 'kortix-apps-domains', environment, fetchImpl });
  return { hostnames, routes, calls, edge, state };
}

describe('Cloudflare for SaaS edge', () => {
  test('attach creates the custom hostname and a route to this environment\'s script, once', async () => {
    const cf = fakeCloudflare();
    const dev = cf.edge('dev');
    const first = await dev.attach('app.shop.example');
    const again = await dev.attach('app.shop.example');
    expect(first.edgeHostnameId).toBe(again.edgeHostnameId);
    expect([...cf.hostnames.values()].map((entry) => entry.hostname)).toEqual(['app.shop.example']);
    expect([...cf.routes.values()]).toEqual([{ id: expect.any(String), pattern: 'app.shop.example/*', script: 'kortix-apps-domains-dev' }]);
  });

  test('a hostname another environment holds is refused, and its detach there touches nothing', async () => {
    const cf = fakeCloudflare();
    await cf.edge('prod').attach('app.shop.example');
    const error = await cf.edge('dev').attach('app.shop.example').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DomainEdgeError);
    expect((error as InstanceType<typeof DomainEdgeError>).code).toBe('app_domain_taken');

    await cf.edge('dev').detach('app.shop.example', null);
    expect(cf.hostnames.size).toBe(1);
    expect([...cf.routes.values()][0]!.script).toBe('kortix-apps-domains-prod');
  });

  test('detach removes the route and the custom hostname; a second detach is not an error', async () => {
    const cf = fakeCloudflare();
    const dev = cf.edge('dev');
    const { edgeHostnameId } = await dev.attach('app.shop.example');
    await dev.detach('app.shop.example', edgeHostnameId);
    await dev.detach('app.shop.example', edgeHostnameId);
    expect(cf.hostnames.size).toBe(0);
    expect(cf.routes.size).toBe(0);
  });

  test('an attach that stopped half-way (hostname made, no route) finishes on retry', async () => {
    const cf = fakeCloudflare();
    cf.hostnames.set('ch-old', { id: 'ch-old', hostname: 'app.shop.example', status: 'pending', ssl: { status: 'validation_timed_out' } });
    const { edgeHostnameId } = await cf.edge('dev').attach('app.shop.example');
    expect(edgeHostnameId).toBe('ch-old');
    // A timed-out certificate restarts.
    expect(cf.calls).toContain('PATCH /custom_hostnames/ch-old');
    expect(cf.routes.size).toBe(1);
  });

  test('an attach whose route Cloudflare refuses leaves nothing on the zone', async () => {
    const cf = fakeCloudflare();
    cf.state.refuseRoutes = true;
    await expect(cf.edge('dev').attach('app.shop.example')).rejects.toMatchObject({ code: 'app_domain_edge_unavailable' });
    expect(cf.hostnames.size).toBe(0);
    expect(cf.routes.size).toBe(0);
  });

  test('status follows the hostname, and a hostname Cloudflare lost is failed', async () => {
    const cf = fakeCloudflare();
    const dev = cf.edge('dev');
    const { edgeHostnameId } = await dev.attach('app.shop.example');
    expect((await dev.status('app.shop.example', edgeHostnameId)).state).toBe('pending');
    const entry = cf.hostnames.get(edgeHostnameId!)!;
    entry.status = 'active';
    entry.ssl.status = 'active';
    expect(await dev.status('app.shop.example', edgeHostnameId)).toEqual({ state: 'active' });
    cf.hostnames.clear();
    expect((await dev.status('app.shop.example', edgeHostnameId)).state).toBe('failed');
  });

  test('a Cloudflare refusal is an edge error the caller can show, never a crash', async () => {
    const edge = cloudflareDomainEdge({
      apiToken: 'token-1', zoneId: 'zone-1', worker: 'kortix-apps-domains', environment: 'dev',
      fetchImpl: (async () => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 })) as unknown as typeof fetch,
    });
    const error = await edge.attach('app.shop.example').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DomainEdgeError);
    expect((error as Error).message).toContain('Authentication error');
  });
});

describe('the shared API token', () => {
  test('at most 4 Cloudflare calls run at once in a process; the rest wait their turn', async () => {
    let running = 0;
    let most = 0;
    const waiting: Array<() => void> = [];
    const fetchImpl = (async () => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => waiting.push(resolve));
      running--;
      return Response.json({
        success: true, errors: [], result: { id: 'ch-1', hostname: 'app.shop.example', status: 'active', ssl: { status: 'active' } },
      });
    }) as unknown as typeof fetch;
    // Two edges, as two requests build them: they share one budget of calls.
    const settings = { apiToken: 'token-1', zoneId: 'zone-1', worker: 'kortix-apps-domains', environment: 'dev', fetchImpl };
    const edges = [cloudflareDomainEdge(settings), cloudflareDomainEdge(settings)];
    const all = Promise.all(Array.from({ length: 10 }, (_, i) => edges[i % 2]!.status('app.shop.example', 'ch-1')));
    const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
    for (let round = 0; round < 10; round++) {
      await yieldTurn();
      expect(running).toBeLessThanOrEqual(4);
      waiting.splice(0).forEach((release) => release());
    }
    expect((await all).every((state) => state.state === 'active')).toBe(true);
    expect(most).toBe(4);
  });
});

describe('custom hostname state', () => {
  const state = (status: string, ssl: string, extra: Record<string, unknown> = {}) =>
    customHostnameState({ id: 'ch', hostname: 'app.shop.example', status, ssl: { status: ssl }, ...extra });

  test('active only when both the hostname and its certificate are', () => {
    expect(state('active', 'active')).toEqual({ state: 'active' });
    expect(state('active', 'pending_validation').state).toBe('pending');
    expect(state('pending', 'initializing')).toEqual({ state: 'pending', detail: 'Waiting for the CNAME record.' });
  });

  test('a blocked hostname or a timed-out certificate fails, with what to fix', () => {
    expect(state('blocked', 'active')).toEqual({ state: 'failed', detail: 'Cloudflare blocked this hostname.' });
    const timedOut = state('active', 'validation_timed_out', { ssl: { status: 'validation_timed_out', validation_errors: [{ message: 'caa_error' }] } });
    expect(timedOut.state).toBe('failed');
    expect(timedOut.state === 'failed' && timedOut.detail).toContain('caa_error');
  });

  test("Cloudflare's own reason for a pending hostname is passed on", () => {
    expect(state('pending', 'initializing', { verification_errors: ['custom hostname does not CNAME to this zone.'] }))
      .toEqual({ state: 'pending', detail: 'custom hostname does not CNAME to this zone.' });
  });
});
