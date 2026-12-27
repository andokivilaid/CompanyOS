import { afterEach, expect, test } from 'bun:test';
import { startCdpRelay, type RunningCdpRelay } from './sdk.ts';

let upstream: ReturnType<typeof Bun.serve> | undefined;
let relay: RunningCdpRelay | undefined;
afterEach(() => {
  relay?.close();
  upstream?.stop(true);
  relay = undefined;
  upstream = undefined;
});

/** An upstream that echoes each message and records the path and query it was reached on. */
function echoServer(seen: string[]) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      const u = new URL(req.url);
      seen.push(`${u.pathname}${u.search}`);
      if (req.headers.get('authorization')) seen.push('AUTHORIZATION SENT');
      return server.upgrade(req) ? undefined : new Response('no', { status: 400 });
    },
    websocket: { message(ws, m) { ws.send(m); } },
  });
}

test('the relay answers a loopback URL that carries no token, and pipes both ways to the tokened upstream', async () => {
  const seen: string[] = [];
  upstream = echoServer(seen);
  relay = startCdpRelay(`ws://127.0.0.1:${upstream.port}/cdp?t=synthetic-token`);
  expect(relay.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[0-9a-f-]{36}$/);
  expect(relay.url).not.toContain('synthetic-token');
  const ws = new WebSocket(relay.url);
  const reply = await new Promise<string>((resolve, reject) => {
    ws.onopen = () => ws.send('{"id":1,"method":"Browser.getVersion"}');
    ws.onmessage = (e) => resolve(String(e.data));
    ws.onerror = () => reject(new Error('relay socket error'));
    setTimeout(() => reject(new Error('timeout')), 5000);
  });
  expect(reply).toBe('{"id":1,"method":"Browser.getVersion"}');
  expect(seen).toEqual(['/cdp?t=synthetic-token']);
  expect(relay.connections()).toBe(1);
  ws.close();
});

test('the relay refuses any other path, so a guessed port alone reaches nothing', async () => {
  upstream = echoServer([]);
  relay = startCdpRelay(`ws://127.0.0.1:${upstream.port}/cdp?t=synthetic-token`);
  const other = relay.url.replace(/[0-9a-f-]{36}$/, '00000000-0000-4000-8000-000000000000');
  const res = await fetch(other.replace('ws://', 'http://'));
  expect(res.status).toBe(404);
});
