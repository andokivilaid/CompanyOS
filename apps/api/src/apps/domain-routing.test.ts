import { afterEach, describe, expect, mock, test } from 'bun:test';

process.env.INTERNAL_KORTIX_ENV = 'dev';
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.KORTIX_URL = 'https://dev-api.kortix.com';
process.env.FRONTEND_URL = 'https://dev.kortix.com';
process.env.KORTIX_APPS_BASE_DOMAIN = 'apps.kortix.com';
process.env.KORTIX_APPS_EDGE_SECRET = 'test-apps-edge-secret-at-least-sixteen';
delete process.env.KORTIX_APPS_ALLOW_DIRECT_EDGE;

/** The connected domains: hostname -> route key. Every read is recorded. */
const connected = new Map([['app.shop.example', 'cccccccccccccccc']]);
const lookups: string[] = [];
mock.module('./domain-lookup', () => ({
  SERVING_DOMAIN_STATUSES: ['connecting', 'active'],
  customDomainRouteKey: async (hostname: string) => {
    lookups.push(hostname);
    return connected.get(hostname) ?? null;
  },
  customDomainServes: async (hostname: string) => connected.has(hostname),
  forgetCustomDomain: () => {},
}));

const { appEdgeSignature, resolveServedAppRequest } = await import('./public-proxy-edge');
const { customDomainTlsCheckStatus } = await import('./edge');
const { ownDomainHost } = await import('./public-proxy-headers');

afterEach(() => {
  lookups.length = 0;
  delete process.env.KORTIX_APPS_ALLOW_DIRECT_EDGE;
});

/** A request as the Apps Worker forwards it to the API: the public host in a signed header. */
async function fromWorker(publicHost: string, path = '/', sign = true) {
  const timestamp = String(Date.now());
  const headers: Record<string, string> = { 'x-kortix-app-host': publicHost, 'x-kortix-app-timestamp': timestamp };
  if (sign) headers['x-kortix-app-signature'] = appEdgeSignature(timestamp, publicHost, 'GET', path);
  const request = new Request(`https://dev-api.kortix.com${path}`, { headers });
  return { request, url: new URL(request.url) };
}

describe('which App a request on a custom domain is for', () => {
  test('behind the Worker, a signed custom host resolves to its App on the http service', async () => {
    const { request, url } = await fromWorker('app.shop.example', '/pricing');
    expect(await resolveServedAppRequest(request, url)).toEqual({
      routeKey: 'cccccccccccccccc',
      local: false,
      service: 'http',
      publicHost: 'app.shop.example',
      customDomain: true,
    });
  });

  test('a host nobody connected is not an App request, and the API serves it as before', async () => {
    const { request, url } = await fromWorker('unknown.shop.example');
    expect(await resolveServedAppRequest(request, url)).toBeNull();
  });

  test('an unsigned or forged claim never reaches the database', async () => {
    const unsigned = await fromWorker('app.shop.example', '/', false);
    expect(await resolveServedAppRequest(unsigned.request, unsigned.url)).toBeNull();
    const forged = await fromWorker('app.shop.example');
    forged.request.headers.set('x-kortix-app-signature', 'forged');
    expect(await resolveServedAppRequest(forged.request, forged.url)).toBeNull();
    expect(lookups).toEqual([]);
  });

  test('an ordinary API request costs no lookup', async () => {
    const request = new Request('https://dev-api.kortix.com/v1/health');
    expect(await resolveServedAppRequest(request, new URL(request.url))).toBeNull();
    expect(lookups).toEqual([]);
  });

  test("behind the operator's own proxy, the real Host decides, and the deployment's own hosts are never looked up", async () => {
    process.env.KORTIX_APPS_ALLOW_DIRECT_EDGE = 'true';
    const direct = new Request('https://app.shop.example/');
    expect((await resolveServedAppRequest(direct, new URL(direct.url)))?.routeKey).toBe('cccccccccccccccc');
    for (const host of ['dev-api.kortix.com', 'dev.kortix.com', 'kortix-api:8008', '10.0.0.5', 'app.localhost']) {
      const request = new Request(`http://${host}/v1/health`);
      expect(await resolveServedAppRequest(request, new URL(request.url))).toBeNull();
    }
    expect(lookups).toEqual(['app.shop.example']);
  });

  test('an App host keeps resolving by its name, with no lookup', async () => {
    const { request, url } = await fromWorker('dev-store-aaaaaaaaaaaaaaaa.apps.kortix.com');
    expect((await resolveServedAppRequest(request, url))?.routeKey).toBe('aaaaaaaaaaaaaaaa');
    expect(lookups).toEqual([]);
  });
});

describe('whose framing rule a response gets', () => {
  // Every path that proxies to an App (the main one, the bindings mount) reads
  // this from the host the request came in on, so none can forget it.
  test("a custom domain is the owner's: it never gets the *.kortix.com framing rule", () => {
    expect(ownDomainHost('app.shop.example')).toBe(true);
    expect(ownDomainHost('dev-store-cccccccccccccccc.apps.kortix.com')).toBe(false);
  });
});

describe('on-demand TLS for a custom domain (self-host Caddy)', () => {
  const proven = async (hostname: string) => connected.has(hostname);

  test('200 only for a domain whose ownership Kortix verified', async () => {
    expect(await customDomainTlsCheckStatus('app.shop.example', proven)).toBe(200);
    expect(await customDomainTlsCheckStatus('other.shop.example', proven)).toBe(403);
  });

  test("403 for a name that cannot be a custom domain, or one of this deployment's own", async () => {
    for (const domain of [null, '', 'localhost', '203.0.113.7', 'dev.kortix.com', 'x.apps.kortix.com', 'app.shop.example.']) {
      expect(await customDomainTlsCheckStatus(domain, proven)).toBe(403);
    }
  });
});
