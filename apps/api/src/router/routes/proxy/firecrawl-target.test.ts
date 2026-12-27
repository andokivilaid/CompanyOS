import { afterEach, expect, spyOn, test } from 'bun:test';
import { HTTPException } from 'hono/http-exception';
import type { ProxyServiceConfig } from '../../config/proxy-services';
import { callKortixProxy } from './handlers';

// Kortix Toolbox's web tools reach Firecrawl through callKortixProxy, not the
// HTTP route: the target check must run there too, before any credit hold or fetch.
const firecrawl: ProxyServiceConfig = {
  name: 'firecrawl',
  targetBaseUrl: 'https://firecrawl.example.test',
  getKortixApiKey: () => 'test-key',
  keyInjection: { type: 'header', headerName: 'Authorization', prefix: 'Bearer ' },
  allowedRoutes: [{ path: '/v1/scrape', methods: ['POST'] }],
  billingToolName: 'proxy_firecrawl',
};

const fetchSpy = spyOn(globalThis, 'fetch');
afterEach(() => fetchSpy.mockClear());

test('callKortixProxy refuses a loopback, private or metadata target with 400 and never fetches', async () => {
  for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/admin']) {
    const call = callKortixProxy({ service: firecrawl, accountId: 'acct', method: 'POST', subPath: '/v1/scrape', body: JSON.stringify({ url }) });
    const error = await call.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(HTTPException);
    expect((error as HTTPException).status).toBe(400);
  }
  expect(fetchSpy).not.toHaveBeenCalled();
});
