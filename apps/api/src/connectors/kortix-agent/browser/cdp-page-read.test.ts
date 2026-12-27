import { afterAll, expect, test } from 'bun:test';
import { config } from '../../../config';
import { currentPage } from './platinum';

let mode = 'normal';
let minted = 0;
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, srv) {
    if (new URL(req.url).pathname.endsWith('/cdp-url')) {
      minted++;
      return Response.json({ cdp_url: `ws://127.0.0.1:${srv.port}/socket`, expires_at: '2099-01-01T00:00:00Z' });
    }
    return srv.upgrade(req) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    message(ws, raw) {
      const message = JSON.parse(String(raw));
      if (mode === 'timeout') return;
      if (mode === 'refused') { ws.close(); return; }
      if (mode === 'rpc') { ws.send(JSON.stringify({ id: message.id, error: { message: 'refused method' } })); return; }
      ws.send('malformed');
      ws.send(JSON.stringify({ method: 'Target.targetCreated' }));
      ws.send(JSON.stringify({ id: 99, result: { targetInfos: [] } }));
      ws.send(JSON.stringify({ id: message.id, result: { targetInfos: [
        { type: 'page', url: 'https://example.test/first', title: 'First' },
        { type: 'page', url: 'about:blank', title: 'Blank', attached: true },
        { type: 'page', url: 'https://example.test/attached', title: 'Attached', attached: true },
      ] } }));
    },
  },
});
const originalUrl = config.PLATINUM_API_URL;
const originalKey = config.PLATINUM_API_KEY;
config.PLATINUM_API_URL = `http://127.0.0.1:${server.port}`;
config.PLATINUM_API_KEY = 'synthetic';
afterAll(() => { config.PLATINUM_API_URL = originalUrl; config.PLATINUM_API_KEY = originalKey; server.stop(true); });

test('currentPage prefers the attached HTTP page, retaining its cached URL on timeout and RPC error only', async () => {
  const page = await currentPage('synthetic-page-read', 100);
  expect(page?.url).toBe('https://example.test/attached');
  expect(page?.title).toBe('Attached');
  expect(minted).toBe(1);
  mode = 'timeout';
  expect(await currentPage('synthetic-page-read', 10)).toBeNull();
  mode = 'rpc';
  expect(await currentPage('synthetic-page-read', 100)).toBeNull();
  expect(minted).toBe(1);
  mode = 'normal';
  expect((await currentPage('synthetic-page-read', 100))?.title).toBe('Attached');
  expect(minted).toBe(1);
  mode = 'refused';
  expect(await currentPage('synthetic-page-read', 100)).toBeNull();
  mode = 'normal';
  expect((await currentPage('synthetic-page-read', 100))?.title).toBe('Attached');
  expect(minted).toBe(2);
});
