import { afterAll, expect, test } from 'bun:test';
import { openPage, warmCdp } from './platinum';

let mode = 'normal';
let calls: Array<{ id: number; method: string; params: Record<string, unknown>; sessionId?: string }> = [];
let closed = 0;
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('', { status: 404 }); },
  websocket: {
    message(ws, raw) {
      const message = JSON.parse(String(raw));
      calls.push(message);
      if (mode === 'silent') return;
      if (mode === 'close') { ws.close(); return; }
      ws.send('not json');
      ws.send(JSON.stringify({ method: 'Target.targetCreated', params: {} }));
      ws.send(JSON.stringify({ id: message.id + 100, result: { wrong: true } }));
      if (mode === 'rpc') { ws.send(JSON.stringify({ id: message.id, error: { message: 'synthetic refusal' } })); return; }
      const result = message.method === 'Target.getTargets'
        ? { targetInfos: mode === 'empty' ? [] : [{ targetId: 'page', type: 'page', url: mode === 'nonblank' ? 'https://example.test/held' : 'about:blank' }] }
        : message.method === 'Target.createTarget' ? { targetId: 'created' }
        : message.method === 'Target.attachToTarget' ? { sessionId: 'attached' } : {};
      ws.send(JSON.stringify({ id: message.id, result }));
    },
    close() { closed++; },
  },
});
afterAll(() => server.stop(true));
const url = `ws://127.0.0.1:${server.port}`;
function reset(value: string) { mode = value; calls = []; closed = 0; }

test('navigation ignores malformed JSON, events and unrelated response ids, and uses the attached session', async () => {
  reset('normal');
  await openPage(url, 'https://example.test/new', 100);
  expect(calls.map(c => c.method)).toEqual(['Target.getTargets', 'Target.attachToTarget', 'Page.navigate']);
  expect(calls.map(c => c.id)).toEqual([1, 2, 3]);
  expect(calls[2]?.sessionId).toBe('attached');
  expect(calls[2]?.params).toEqual({ url: 'https://example.test/new' });
});
test('onlyIfBlank preserves a nonblank page', async () => {
  reset('nonblank');
  await openPage(url, 'https://example.test/new', 100, { onlyIfBlank: true });
  expect(calls.map(c => c.method)).toEqual(['Target.getTargets']);
});
test('navigation creates a missing target before attaching', async () => {
  reset('empty');
  await openPage(url, 'https://example.test/new', 100);
  expect(calls.map(c => c.method)).toEqual(['Target.getTargets', 'Target.createTarget', 'Target.attachToTarget', 'Page.navigate']);
  expect(calls[2]?.params).toEqual({ targetId: 'created', flatten: true });
});
test('navigation retains the RPC message and warm-up returns false', async () => {
  reset('rpc');
  await expect(openPage(url, 'https://example.test/new', 100)).rejects.toThrow('synthetic refusal');
  expect(await warmCdp(url, { budgetMs: 10, roundMs: 10 })).toBe(false);
});
test('a closed socket with a pending navigation retains the navigation deadline error', async () => {
  reset('close');
  await expect(openPage(url, 'https://example.test/new', 10)).rejects.toThrow('the browser did not open the page in time');
});
test('a deadline closes the socket and a later navigation remains independent', async () => {
  reset('silent');
  await expect(openPage(url, 'https://example.test/new', 10)).rejects.toThrow('the browser did not open the page in time');
  mode = 'normal';
  await openPage(url, 'https://example.test/next', 100);
  expect(closed).toBeGreaterThanOrEqual(1);
});
