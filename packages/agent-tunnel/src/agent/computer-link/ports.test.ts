import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LinkTimers } from './client';
import {
  LocalPortRegistry,
  PortMemory,
  SessionPorts,
  isDatabasePort,
  rewriteLocalUrl,
  type PortsOptions,
} from './ports';

// ── Real loopback helpers ───────────────────────────────────────────────────

function listen(port: number, host: string): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', () => resolve(null));
    server.listen({ port, host, exclusive: true, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => resolve(server));
  });
}

const close = (server: Server | null) => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));

/** A base number with `count` consecutive ports free on both loopbacks, chosen from the OS's ephemeral range. */
async function freeRun(count: number): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const probe = await listen(0, '127.0.0.1');
    const base = (probe!.address() as { port: number }).port;
    await close(probe);
    if (base + count > 65535) continue;
    const held: Array<Server | null> = [];
    let ok = true;
    for (let port = base; port < base + count && ok; port++) {
      for (const host of ['127.0.0.1', '::1']) {
        const server = await listen(port, host);
        held.push(server);
        if (!server && host === '127.0.0.1') ok = false;
      }
    }
    await Promise.all(held.map(close));
    if (ok) return base;
  }
  throw new Error('no free port run');
}

function connects(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await Bun.sleep(5);
  }
}

class ManualTimers implements LinkTimers {
  t = 1_000_000;
  private seq = 0;
  private tasks = new Map<number, { at: number; fn: () => void; every?: number }>();
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (id: unknown) => void this.tasks.delete(id as number);
  setInterval = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.t + ms, fn, every: ms });
    return id;
  };
  clearInterval = (id: unknown) => void this.tasks.delete(id as number);
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void; every?: number }] | null = null;
      for (const entry of this.tasks) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      const [id, task] = next;
      this.t = Math.max(this.t, task.at);
      if (task.every) task.at = Math.max(task.at, this.t) + task.every;
      else this.tasks.delete(id);
      task.fn();
    }
    this.t = end;
  }
}

const flush = () => Bun.sleep(20);

// ── Fixtures ────────────────────────────────────────────────────────────────

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function homeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'computer-ports-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function block(port: number, host = '127.0.0.1'): Promise<Server> {
  const server = await listen(port, host);
  if (!server) throw new Error(`could not block ${host}:${port}`);
  cleanups.push(() => close(server));
  return server;
}

interface Harness {
  ports: SessionPorts;
  connections: Array<{ port: number; socket: Socket }>;
  changes: Array<Array<{ port: number; local: number }>>;
  probed: number[];
  lines: string[];
}

function session(
  sessionId: string,
  shared: { registry: LocalPortRegistry; memory: PortMemory },
  extra: Partial<PortsOptions> = {},
): Harness {
  const h: Harness = { ports: null as unknown as SessionPorts, connections: [], changes: [], probed: [], lines: [] };
  h.ports = new SessionPorts({
    sessionId,
    registry: shared.registry,
    memory: shared.memory,
    onConnection: (port, socket) => {
      h.connections.push({ port, socket });
      socket.destroy();
    },
    onChange: (forwarded) => h.changes.push(forwarded.map(({ port, local }) => ({ port, local }))),
    log: (line) => h.lines.push(line),
    probeHttp: async (local) => {
      h.probed.push(local);
      return 'unknown';
    },
    ...extra,
  });
  cleanups.push(() => h.ports.close());
  return h;
}

function shared() {
  return { registry: new LocalPortRegistry(), memory: new PortMemory(homeDir()) };
}

// ── Bind, shift, remember, return ───────────────────────────────────────────

describe('forwarding a sandbox port to this computer', () => {
  test('the same number when it is free, on 127.0.0.1 and ::1', async () => {
    const p = await freeRun(3);
    const h = session('ses_1', shared());
    await h.ports.update([{ port: p, name: 'node' }]);
    expect(h.ports.forwarded()).toEqual([{ port: p, local: p, name: 'node' }]);
    expect(h.changes.at(-1)).toEqual([{ port: p, local: p }]);
    expect(await connects(p, '127.0.0.1')).toBe(true);
    await until(() => h.connections.length === 1);
    if (await connects(p, '::1')) await until(() => h.connections.length === 2);
    expect(h.connections.every((c) => c.port === p)).toBe(true);
  });

  test('a number taken here shifts to the next free one, and the log says so', async () => {
    const p = await freeRun(4);
    await block(p);
    const timers = new ManualTimers();
    const h = session('ses_1', shared(), { timers });
    await h.ports.update([{ port: p }]);
    expect(h.ports.forwarded()).toEqual([{ port: p, local: p + 1 }]);
    expect(await connects(p + 1)).toBe(true);
    await until(() => h.connections.length === 1);
    expect(h.connections[0]!.port).toBe(p);
    expect(h.lines).toContain(`Port ${p} is on localhost:${p + 1} (${p} is taken here)`);
  });

  test('a program listening only on ::1 is never shadowed', async () => {
    const p = await freeRun(3);
    const v6 = await listen(p, '::1');
    if (!v6) return; // no IPv6 loopback here
    cleanups.push(() => close(v6));
    const h = session('ses_1', shared());
    await h.ports.update([{ port: p }]);
    expect(h.ports.forwarded()[0]!.local).toBe(p + 1);
  });

  test('a shifted port takes the number this session got last time', async () => {
    const p = await freeRun(5);
    await block(p);
    const s = shared();
    s.memory.remember('ses_1', p, p + 3);
    const h = session('ses_1', s);
    await h.ports.update([{ port: p }]);
    expect(h.ports.forwarded()[0]!.local).toBe(p + 3);
    // Another session does not get this session's remembered number.
    const p2 = p + 2;
    await block(p2);
    const other = session('ses_2', s);
    await other.ports.update([{ port: p2 }]);
    expect(other.ports.forwarded()[0]!.local).toBe(p2 + 2);
  });

  test('a new shift is remembered in the agent home', async () => {
    const p = await freeRun(3);
    await block(p);
    const dir = homeDir();
    const h = session('ses_1', { registry: new LocalPortRegistry(), memory: new PortMemory(dir) });
    await h.ports.update([{ port: p }]);
    expect(new PortMemory(dir).recall('ses_1', p)).toBe(p + 1);
  });

  test('a shifted port moves back to its own number once it is free: new listener first, then the old closes', async () => {
    const p = await freeRun(3);
    const blocker = await block(p);
    const timers = new ManualTimers();
    const h = session('ses_1', shared(), { timers });
    await h.ports.update([{ port: p }]);
    expect(h.ports.forwarded()[0]!.local).toBe(p + 1);
    await h.ports.checkReturn();
    expect(h.ports.forwarded()[0]!.local).toBe(p + 1); // still taken
    await close(blocker);
    timers.advance(5_000); // the 5 s check
    await until(() => h.ports.forwarded()[0]!.local === p);
    expect(h.changes.at(-1)).toEqual([{ port: p, local: p }]);
    expect(await connects(p)).toBe(true);
    await until(() => !h.ports.listening(p + 1));
    expect(await connects(p + 1)).toBe(false);
  });

  test('two sessions: the first to claim a number keeps it; the other shifts and does not take it back', async () => {
    const p = await freeRun(4);
    const s = shared();
    const first = session('ses_1', s);
    const second = session('ses_2', s);
    await Promise.all([first.ports.update([{ port: p }]), second.ports.update([{ port: p }])]);
    const locals = [first.ports.forwarded()[0]!.local, second.ports.forwarded()[0]!.local].sort();
    expect(locals).toEqual([p, p + 1]);
    const shifted = first.ports.forwarded()[0]!.local === p ? second : first;
    await shifted.ports.checkReturn();
    expect(shifted.ports.forwarded()[0]!.local).toBe(p + 1);
    expect(s.registry.isForwarded(p)).toBe(true);
    expect(s.registry.isForwarded(p + 1)).toBe(true);
  });

  test('a port that leaves the list closes after 2 s; one that comes back in time keeps its listener', async () => {
    const p = await freeRun(3);
    const timers = new ManualTimers();
    const h = session('ses_1', shared(), { timers });
    await h.ports.update([{ port: p }, { port: p + 1 }]);
    await h.ports.update([]);
    timers.advance(1_000);
    await h.ports.update([{ port: p + 1 }]);
    timers.advance(1_000);
    await flush();
    expect(h.ports.forwarded().map((f) => f.port)).toEqual([p + 1]);
    expect(await connects(p)).toBe(false);
    expect(await connects(p + 1)).toBe(true);
    expect(h.changes.at(-1)).toEqual([{ port: p + 1, local: p + 1 }]);
  });

  test('ports below 1024 are never forwarded; close() releases every listener', async () => {
    const p = await freeRun(2);
    const s = shared();
    const h = session('ses_1', s);
    await h.ports.update([{ port: 80 }, { port: p }]);
    expect(h.ports.forwarded().map((f) => f.port)).toEqual([p]);
    await h.ports.close();
    expect(s.registry.isForwarded(p)).toBe(false);
    expect(await connects(p)).toBe(false);
  });
});

// ── Web servers ─────────────────────────────────────────────────────────────

describe('which ports a browser opens', () => {
  test('a port that answers HTTP is marked web; another is not', async () => {
    const p = await freeRun(2);
    const h = session('ses_1', shared(), { probeHttp: async (local) => (local === p ? 'http' : 'tcp') });
    await h.ports.update([{ port: p }, { port: p + 1 }]);
    await flush();
    expect(h.ports.forwarded()).toEqual([{ port: p, local: p, web: true }, { port: p + 1, local: p + 1 }]);
    expect(h.changes).toHaveLength(2); // bound, then known as web
  });

  test('a probe that gets no answer is tried up to 6 times; database ports are never probed', async () => {
    expect([5432, 3306, 6379, 27017].every(isDatabasePort)).toBe(true);
    expect(isDatabasePort(3000)).toBe(false);
    const p = await freeRun(2);
    const timers = new ManualTimers();
    const h = session('ses_1', shared(), { timers });
    await h.ports.update([{ port: p }]);
    for (let i = 0; i < 10; i++) {
      timers.advance(5_000);
      await flush();
    }
    expect(h.probed).toHaveLength(6);
  });
});

// ── open: localhost URLs ────────────────────────────────────────────────────

describe('rewriting a localhost URL to the forwarded port', () => {
  const forwards = new Map([
    [3000, 3001],
    [8080, 8080],
    [80, 5080],
  ]);
  const rows: Array<[string, string]> = [
    ['http://localhost:3000/', 'http://localhost:3001/'],
    ['http://localhost:3000', 'http://localhost:3001'],
    ['http://127.0.0.1:3000/a?b=1#c', 'http://localhost:3001/a?b=1#c'],
    ['http://0.0.0.0:3000/x', 'http://localhost:3001/x'],
    ['http://[::1]:3000/', 'http://localhost:3001/'],
    ['http://[::]:3000/', 'http://localhost:3001/'],
    ['https://localhost:3000/secure', 'https://localhost:3001/secure'],
    ['HTTP://LOCALHOST:3000/', 'HTTP://localhost:3001/'],
    ['http://localhost:8080/', 'http://localhost:8080/'],
    ['http://localhost/', 'http://localhost:5080/'],
    ['http://localhost?x=1', 'http://localhost:5080?x=1'],
    ['https://localhost/', 'https://localhost/'],
    ['http://localhost:4000/', 'http://localhost:4000/'],
    ['http://localhost.evil.com:3000/', 'http://localhost.evil.com:3000/'],
    ['http://localhost@evil.com:3000/', 'http://localhost@evil.com:3000/'],
    ['http://127.0.0.1.nip.io:3000/', 'http://127.0.0.1.nip.io:3000/'],
    ['https://example.com/localhost:3000', 'https://example.com/localhost:3000'],
    ['mailto:dev@localhost', 'mailto:dev@localhost'],
    ['http://localhost:99999/', 'http://localhost:99999/'],
  ];
  for (const [input, output] of rows) {
    test(`${input} → ${output}`, () => {
      expect(rewriteLocalUrl(input, (port) => forwards.get(port))).toBe(output);
    });
  }
});
