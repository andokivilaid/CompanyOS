// A page of an App loads ~200 files at once. Each one used to mint its own
// provider token (Platinum `POST /expose`), and the provider refused up to half
// of a burst. These tests pin the shared cache: one provider call per sandbox
// port for a whole burst, a fresh one after the edge refuses the token, and a
// WebSocket upgrade that still resolves fresh.
//
// `getProvider` is replaced process-wide (mock.module), so this lives in its
// own file, like sandbox-proxy/backend-ingress-attribution.test.ts.
import { describe, expect, mock, test } from 'bun:test';
import * as realProviders from '../platform/providers';

const calls: Array<{ externalId: string; port: number; transport: string }> = [];
let minted = 0;

mock.module('../platform/providers', () => ({
  ...realProviders,
  getProvider: () => ({
    async resolveIngress(externalId: string, request: { port: number; transport: string }) {
      calls.push({ externalId, port: request.port, transport: request.transport });
      await new Promise((resolve) => setTimeout(resolve, 5));
      minted += 1;
      return { url: `https://${request.port}-box.test`, headers: { 'x-pt-preview-token': `t${minted}` }, effectivePort: request.port };
    },
    routeIngress: (request: { port: number }) => ({ effectivePort: request.port }),
  }),
}));

const { AppHostingProvider, APP_INGRESS_PORT } = await import('./hosting');

describe('App HTTP ingress cache', () => {
  test('212 concurrent requests share one provider call; a refused token is minted once more', async () => {
    const hosting = new AppHostingProvider();
    const burst = await Promise.all(Array.from({ length: 212 }, () => hosting.ingress('platinum', 'sbx-burst', 'http')));
    expect(calls.filter((call) => call.externalId === 'sbx-burst')).toEqual([
      { externalId: 'sbx-burst', port: APP_INGRESS_PORT, transport: 'http' },
    ]);
    expect(new Set(burst.map((ingress) => ingress.headers['x-pt-preview-token'])).size).toBe(1);

    const later = await hosting.ingress('platinum', 'sbx-burst', 'http');
    expect(later.headers).toEqual(burst[0].headers);
    expect(calls.filter((call) => call.externalId === 'sbx-burst')).toHaveLength(1);

    await hosting.forgetIngress('sbx-burst');
    const fresh = await hosting.ingress('platinum', 'sbx-burst', 'http');
    expect(fresh.headers['x-pt-preview-token']).not.toBe(burst[0].headers['x-pt-preview-token']);
    expect(calls.filter((call) => call.externalId === 'sbx-burst')).toHaveLength(2);
  });

  test('a named service port has its own entry; a WebSocket upgrade resolves fresh each time', async () => {
    const hosting = new AppHostingProvider();
    await hosting.ingress('platinum', 'sbx-ports', 'http', 4321);
    await hosting.ingress('platinum', 'sbx-ports', 'http', 4321);
    await hosting.ingress('platinum', 'sbx-ports', 'websocket', 4321);
    await hosting.ingress('platinum', 'sbx-ports', 'websocket', 4321);
    expect(calls.filter((call) => call.externalId === 'sbx-ports')).toEqual([
      { externalId: 'sbx-ports', port: 4321, transport: 'http' },
      { externalId: 'sbx-ports', port: 4321, transport: 'websocket' },
      { externalId: 'sbx-ports', port: 4321, transport: 'websocket' },
    ]);
  });
});
