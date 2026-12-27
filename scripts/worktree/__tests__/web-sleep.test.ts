import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cpuSecondsByPid, idleWindowMs, parseIdleMs, parsePsTime, shouldWake, startSleepyWeb, treeCpuDelta, type SleepyWeb } from '../lib/web-sleep';
import { webTurns } from '../lib/web-turns';

const req = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Request(`http://localhost:1${path}`, { headers, method });

describe('shouldWake: which request is worth a next dev', () => {
  test.each([
    ['a page opened in a browser', req('/workspaces/x', { 'sec-fetch-mode': 'navigate' })],
    ['curl and scripts, which send no sec-fetch-mode', req('/')],
    ['a client-side navigation in an open tab', req('/workspaces/x?_rsc=1', { 'sec-fetch-mode': 'cors', rsc: '1' })],
    ['a chunk an open tab needs after a click', req('/_next/static/chunks/a.js', { 'sec-fetch-mode': 'no-cors' })],
    ['a server action', req('/workspaces/x', { 'sec-fetch-mode': 'cors', 'next-action': 'a' }, 'POST')],
    ['an image a click in an open tab shows', req('/images/a.png', { 'sec-fetch-mode': 'no-cors' })],
    ['an optimized image', req('/_next/image?url=a', { 'sec-fetch-mode': 'no-cors' })],
    ['a token refresh, so an open tab keeps working', req('/api/auth/session', { 'sec-fetch-mode': 'cors' })],
  ])('wakes for %s', (_n, r) => expect(shouldWake(r)).toBe(true));

  test.each([
    ['the 60 s maintenance poll of a forgotten tab', req('/api/maintenance', { 'sec-fetch-mode': 'cors' })],
    ['telemetry of an open tab', req('/monitoring?o=1', { 'sec-fetch-mode': 'cors' }, 'POST')],
    ['a link prefetch', req('/workspaces/x?_rsc=1', { 'sec-fetch-mode': 'cors', rsc: '1', 'next-router-prefetch': '1' })],
    ['an HMR reconnect', req('/_next/hmr?id=1')],
    ['a dev-overlay call', req('/_next/original-stack-frames')],
  ])('stays asleep for %s', (_n, r) => expect(shouldWake(r)).toBe(false));
});

describe('idle detection', () => {
  test('parses macOS and Linux ps times', () => {
    expect(parsePsTime('0:01.50')).toBe(1.5);
    expect(parsePsTime('1289:46.11')).toBeCloseTo(77386.11);
    expect(parsePsTime('01:02:03')).toBe(3723);
    expect(parsePsTime('2-01:00:00')).toBe(176400);
  });
  test('sums only the CPU a tree used since the last sample; an exited worker never counts as negative', () => {
    const before = cpuSecondsByPid('  10 0:10.00\n  11 0:05.00\n  99 9:00.00\n');
    const after = cpuSecondsByPid('  10 0:11.00\n  12 0:00.50\n  99 9:30.00\n');
    expect(treeCpuDelta([10, 11, 12], before, after)).toBeCloseTo(1.5);
  });
  test('the idle window is configurable, can be turned off, and shrinks when the machine is short of memory', () => {
    expect(parseIdleMs(undefined)).toBe(600_000);
    expect(parseIdleMs('3m')).toBe(180_000);
    expect(parseIdleMs('off')).toBeNull();
    expect(() => parseIdleMs('soon')).toThrow('KORTIX_WORKTREE_WEB_IDLE');
    expect(idleWindowMs(600_000, false)).toBe(600_000);
    expect(idleWindowMs(600_000, true)).toBe(120_000);
    expect(idleWindowMs(60_000, true)).toBe(60_000);
    expect(idleWindowMs(600_000, false, true)).toBe(15_000);
  });
});

describe('startSleepyWeb: one port, handed between the holder and next dev', () => {
  let web: SleepyWeb | null = null;
  afterEach(async () => { await web?.stop(); web = null; });
  const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });
  const fakeNext = (port: number, body = 'next') => () => Bun.spawn([process.execPath, '-e', `Bun.serve({ port: ${port}, fetch: () => new Response('${body}') })`], { stdout: 'ignore', stderr: 'ignore' });
  const logs: string[] = [];
  const start = (port: number, spawn: () => ReturnType<typeof Bun.spawn>) => startSleepyWeb({ port, spawn, idleMs: 600_000, log: (s) => logs.push(s) });

  test('boots nothing until a page is opened, then answers at the same URL', async () => {
    const port = await freePort();
    web = await start(port, fakeNext(port));
    expect(web.state()).toBe('asleep');
    const poll = await fetch(`http://localhost:${port}/api/maintenance`, { headers: { 'sec-fetch-mode': 'cors' } });
    expect(poll.status).toBe(503);
    expect(web.state()).toBe('asleep');
    expect(await fetch(`http://localhost:${port}/workspaces/x?tab=1`).then((r) => [r.url, r.text()] as const).then(async ([u, t]) => [u, await t])).toEqual([`http://localhost:${port}/workspaces/x?tab=1`, 'next']);
    expect(web.state()).toBe('awake');
  });

  test('accepts a cookie header bigger than the 16 KB default (localhost cookies of many worktrees pile up)', async () => {
    const port = await freePort();
    web = await start(port, fakeNext(port));
    const r = await fetch(`http://localhost:${port}/api/maintenance`, { headers: { 'sec-fetch-mode': 'cors', cookie: `a=${'x'.repeat(30_000)}` } });
    expect(r.status).toBe(503);
  });

  test('a tab in line says so, and its page comes once the turn is free', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-sleep-'));
    const port = await freePort();
    const limits = { awake: 4, compiling: 1 };
    const other = webTurns({ dir, port: 1, limits, log: () => {} });
    await other.take(() => false);
    web = await startSleepyWeb({ port, spawn: fakeNext(port), idleMs: 600_000, log: () => {}, tabWaitMs: 100, turns: webTurns({ dir, port, limits, log: () => {} }) });
    try {
      const tab = await fetch(`http://localhost:${port}/x`, { headers: { 'sec-fetch-dest': 'document' } });
      expect(tab.status).toBe(503);
      expect(await tab.text()).toContain('1 page of other worktrees compiles first.');
      const again = fetch(`http://localhost:${port}/x`).then((r) => r.text()); // what the tab does by itself
      other.release();
      expect(await again).toBe('next');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a source edit wakes a sleeping server only while a tab is open', async () => {
    const src = mkdtempSync(join(tmpdir(), 'web-src-'));
    const port = await freePort();
    web = await startSleepyWeb({ port, spawn: fakeNext(port), idleMs: 600_000, log: () => {}, sources: [src] });
    try {
      writeFileSync(join(src, 'page.tsx'), '1');
      await Bun.sleep(400);
      expect(web.state()).toBe('asleep');
      const ws = new WebSocket(`ws://localhost:${port}/_next/hmr?id=1`);
      const closed = new Promise((resolve) => { ws.onclose = resolve; });
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      await Bun.sleep(300);
      writeFileSync(join(src, 'page.tsx'), '2');
      await closed; // Next's client reconnects to the real server and reloads
      expect(web.state()).toBe('awake');
    } finally { rmSync(src, { recursive: true, force: true }); }
  });

  test('with one turn for two worktrees, the second page is served once the first server sleeps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-sleep-'));
    const [one, two] = [await freePort(), await freePort()];
    const turned = (port: number, body: string) => startSleepyWeb({ port, spawn: fakeNext(port, body), idleMs: 600_000, log: () => {}, turns: webTurns({ dir, port, limits: { awake: 1, compiling: 1 }, log: () => {} }) });
    const first = await turned(one, 'one');
    web = await turned(two, 'two');
    try {
      await fetch(`http://localhost:${one}/`);
      const second = fetch(`http://localhost:${two}/`).then((r) => r.text());
      await Bun.sleep(400);
      expect([first.state(), web.pid()]).toEqual(['awake', null]);
      await first.sleep();
      expect(await second).toBe('two');
    } finally { await first.stop(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('sleeps again, frees the process, holds the HMR socket of an open tab, and wakes a second time', async () => {
    const port = await freePort();
    web = await start(port, fakeNext(port));
    await fetch(`http://localhost:${port}/`);
    const pid = web.pid()!;
    await web.sleep();
    expect(web.state()).toBe('asleep');
    expect(() => process.kill(pid, 0)).toThrow();
    const ws = new WebSocket(`ws://localhost:${port}/_next/hmr?id=1`);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    expect(web.state()).toBe('asleep');
    const closed = new Promise((r) => { ws.onclose = r; });
    expect(await fetch(`http://localhost:${port}/`).then((r) => r.text())).toBe('next');
    await closed; // the tab reconnects to the real server
  });

  test('a next dev that dies says so and the next page tries again; the rest of the stack is not touched', async () => {
    const port = await freePort();
    let boots = 0;
    const good = fakeNext(port);
    web = await start(port, () => (++boots === 1 ? Bun.spawn([process.execPath, '-e', 'process.exit(3)']) : good()));
    const failed = await fetch(`http://localhost:${port}/`);
    expect(failed.status).toBe(502);
    expect(await failed.text()).toContain('exited with code 3');
    expect(await fetch(`http://localhost:${port}/`).then((r) => r.text())).toBe('next');
    process.kill(web.pid()!, 'SIGKILL');
    for (let i = 0; i < 50 && web.state() !== 'asleep'; i++) await Bun.sleep(100);
    expect(web.state()).toBe('asleep');
  });
});
