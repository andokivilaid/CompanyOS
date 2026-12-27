/**
 * warmCdp (./platinum.ts): the session browser's warm-up before agent-browser
 * connects. A scripted CDP endpoint answers an attach round fast, slow for its
 * first rounds, or never; warmCdp is true once one round answered in time and
 * false when the budget ran out, and it never throws.
 */
import { afterAll, expect, test } from 'bun:test';
import { warmCdp } from './platinum';

let slowRounds = 0;
let delayMs = 0;
let silent = false;
let rounds = 0;
const server = Bun.serve<{ slow: boolean }>({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, srv) {
    rounds += 1;
    const slow = rounds <= slowRounds;
    return srv.upgrade(req, { data: { slow } }) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    message(ws, raw) {
      if (silent) return;
      const m = JSON.parse(String(raw)) as { id: number; method: string };
      const result =
        m.method === 'Target.getTargets'
          ? { targetInfos: [{ targetId: 'P', type: 'page' }] }
          : m.method === 'Target.attachToTarget'
            ? { sessionId: 'S' }
            : { result: { type: 'number', value: 1 } };
      const answer = () => ws.send(JSON.stringify({ id: m.id, result }));
      if (ws.data.slow) setTimeout(answer, delayMs);
      else answer();
    },
  },
});
afterAll(() => server.stop(true));
const url = `ws://127.0.0.1:${server.port}/?t=synthetic`;
const reset = (o: { slow?: number; delay?: number; silent?: boolean }) => {
  rounds = 0;
  slowRounds = o.slow ?? 0;
  delayMs = o.delay ?? 0;
  silent = o.silent ?? false;
};

test('a browser that answers at once is warm after one round', async () => {
  reset({});
  expect(await warmCdp(url, { budgetMs: 2_000, roundMs: 500 })).toBe(true);
  expect(rounds).toBe(1);
});

test('a browser slow for its first rounds is warm once a round answers in time', async () => {
  reset({ slow: 2, delay: 300 });
  const t0 = Date.now();
  expect(await warmCdp(url, { budgetMs: 5_000, roundMs: 200 })).toBe(true);
  expect(rounds).toBe(3);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
});

test('a browser that never answers is not warm when the budget runs out, and nothing throws', async () => {
  reset({ silent: true });
  const t0 = Date.now();
  expect(await warmCdp(url, { budgetMs: 800, roundMs: 200 })).toBe(false);
  expect(Date.now() - t0).toBeLessThan(2_000);
});

test('an endpoint that refuses the socket is not warm', async () => {
  expect(await warmCdp('ws://127.0.0.1:9/?t=x', { budgetMs: 500, roundMs: 100 })).toBe(false);
});
