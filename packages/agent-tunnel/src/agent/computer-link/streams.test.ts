import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COMPUTER_STREAM_CHUNK,
  COMPUTER_STREAM_WINDOW,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
} from '../../shared/computer-link';
import type { ComputerSystem } from './answer';
import type { TunnelConfig } from '../config';
import { ComputerLinks } from './links';
import { StreamMux } from './streams';

setDefaultTimeout(20_000);

// ── Helpers ─────────────────────────────────────────────────────────────────

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await Bun.sleep(5);
  }
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function listenServer(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1' }, () => resolve((server.address() as { port: number }).port));
  });
}

async function freePort(): Promise<number> {
  for (;;) {
    const server = createServer();
    const port = await listenServer(server);
    await new Promise<void>((r) => server.close(() => r()));
    if (port < 65000) return port;
  }
}

/** A local echo server (this computer's own program): echoes, and ends after the peer ends. */
async function echoServer(): Promise<{ port: number; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket);
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('end', () => socket.end());
    socket.on('error', () => {});
  });
  const port = await listenServer(server);
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  cleanups.push(() => sockets.forEach((s) => s.destroy()));
  return { port, sockets };
}

/**
 * A local client. Not half-open: Bun's `node:net` (this test runtime) breaks
 * half-open sockets; half-close is proven under Node below.
 */
function connect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
    cleanups.push(() => socket.destroy());
  });
}

// ── The fake daemon ─────────────────────────────────────────────────────────

interface DStream {
  port?: number;
  chunks: Buffer[];
  received: number;
  ended: boolean;
  reset: { code: string; message: string } | null;
  credit: number;
  windowsFromComputer: number;
}

class DConn {
  frames: Array<{ kind: number; id: number; body: Uint8Array }> = [];
  forwarded: Array<Array<{ port: number; local: number }>> = [];
  streams = new Map<number, DStream>();
  autoGrant = true;
  closed: number | null = null;
  constructor(readonly ws: { send(data: Uint8Array): void; close(code?: number, reason?: string): void }) {}
  send(kind: number, id: number, body?: Uint8Array) {
    this.ws.send(encodeComputerFrame(kind as never, id, body));
  }
  json(kind: number, id: number, value: unknown) {
    this.send(kind, id, new TextEncoder().encode(JSON.stringify(value)));
  }
  ports(ports: Array<{ port: number; name?: string }>) {
    this.json(ComputerFrameKind.PORTS, 0, { ports });
  }
  stream(id: number): DStream {
    let s = this.streams.get(id);
    if (!s) {
      s = { chunks: [], received: 0, ended: false, reset: null, credit: COMPUTER_STREAM_WINDOW, windowsFromComputer: 0 };
      this.streams.set(id, s);
    }
    return s;
  }
  open(id: number, port: number) {
    this.stream(id).port = port;
    this.json(ComputerFrameKind.STREAM_OPEN, id, { port });
  }
  /** Sends `bytes`, never past the computer's credit. */
  async write(id: number, bytes: Uint8Array) {
    const s = this.stream(id);
    let offset = 0;
    while (offset < bytes.length) {
      if (s.reset) throw new Error('stream reset');
      if (s.credit <= 0) {
        await Bun.sleep(2);
        continue;
      }
      const n = Math.min(COMPUTER_STREAM_CHUNK, s.credit, bytes.length - offset);
      this.send(ComputerFrameKind.STREAM_DATA, id, bytes.subarray(offset, offset + n));
      s.credit -= n;
      offset += n;
    }
  }
  end(id: number) {
    this.send(ComputerFrameKind.STREAM_END, id);
  }
  reset(id: number) {
    this.json(ComputerFrameKind.STREAM_RESET, id, { code: 'ECONNRESET', message: 'test' });
  }
  grant(id: number, n: number) {
    const body = new Uint8Array(4);
    new DataView(body.buffer).setUint32(0, n, false);
    this.send(ComputerFrameKind.STREAM_WINDOW, id, body);
  }
  received(id: number): Buffer {
    return Buffer.concat(this.stream(id).chunks);
  }
  opened(): Array<{ id: number; port: number }> {
    return this.frames
      .filter((f) => f.kind === ComputerFrameKind.STREAM_OPEN)
      .map((f) => ({ id: f.id, port: JSON.parse(new TextDecoder().decode(f.body)).port }));
  }
}

function fakeDaemon(options: { refuseWith?: () => number | null } = {}) {
  const conns: DConn[] = [];
  const server = Bun.serve<{ conn?: DConn }, never>({
    port: 0,
    fetch(req, srv) {
      const status = options.refuseWith?.();
      if (status) return new Response('no', { status });
      return srv.upgrade(req, { data: {} }) ? undefined : new Response('no', { status: 426 });
    },
    websocket: {
      open(ws) {
        ws.data.conn = new DConn(ws as never);
        conns.push(ws.data.conn);
      },
      message(ws, data) {
        const conn = ws.data.conn!;
        const frame = decodeComputerFrame(new Uint8Array(data as unknown as ArrayBuffer));
        if (!frame) return;
        const body = new Uint8Array(frame.body);
        conn.frames.push({ kind: frame.kind, id: frame.id, body });
        const text = () => JSON.parse(new TextDecoder().decode(body));
        switch (frame.kind) {
          case ComputerFrameKind.PING:
            conn.send(ComputerFrameKind.PONG, frame.id);
            break;
          case ComputerFrameKind.FORWARDED:
            conn.forwarded.push(text().forwarded);
            break;
          case ComputerFrameKind.STREAM_OPEN:
            conn.stream(frame.id).port = text().port;
            break;
          case ComputerFrameKind.STREAM_DATA: {
            const s = conn.stream(frame.id);
            s.chunks.push(Buffer.from(body));
            s.received += body.length;
            if (conn.autoGrant) conn.grant(frame.id, body.length);
            break;
          }
          case ComputerFrameKind.STREAM_END:
            conn.stream(frame.id).ended = true;
            break;
          case ComputerFrameKind.STREAM_RESET:
            conn.stream(frame.id).reset = text();
            break;
          case ComputerFrameKind.STREAM_WINDOW: {
            const s = conn.stream(frame.id);
            const n = new DataView(body.buffer, body.byteOffset).getUint32(0, false);
            s.credit += n;
            s.windowsFromComputer += n;
            break;
          }
        }
      },
      close(ws, code) {
        ws.data.conn!.closed = code;
      },
    },
  });
  // Not awaited: Bun's stop() promise can hang after a server-side WebSocket close.
  cleanups.push(() => void server.stop(true));
  return { conns, url: `http://127.0.0.1:${server.port}`, last: () => conns.at(-1)! };
}

function config(overrides: Partial<TunnelConfig> = {}): TunnelConfig {
  return {
    token: 'kortix_tnl_TEST',
    tunnelId: 'tun-1',
    apiUrl: 'http://127.0.0.1:1/v1/tunnel',
    wsPath: '/ws',
    maxFileSize: 1024,
    allowedPaths: [],
    allowedCommands: [],
    blockedCommands: [],
    blockedPaths: [],
    workingDir: '/',
    shellTimeout: 1000,
    shellMaxTimeout: 1000,
    shellMaxOutputSize: 1024,
    shellEnvPassthrough: [],
    enabledCapabilities: ['filesystem', 'shell', 'desktop'],
    ...overrides,
  };
}

function setup(extra: { config?: TunnelConfig; refuseWith?: () => number | null; limits?: Record<string, number>; linkWaitMs?: number } = {}) {
  const daemon = fakeDaemon(extra.refuseWith ? { refuseWith: extra.refuseWith } : {});
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'computer-streams-')));
  mkdirSync(join(home, 'computer'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const launched: string[] = [];
  const lines: string[] = [];
  const opened: string[] = [];
  const system: ComputerSystem = {
    env: {},
    has: () => true,
    run: async (command, args) => {
      opened.push([command, ...args].join(' '));
      return { code: 0, stdout: new Uint8Array() };
    },
    launch: (command) => void launched.push(command),
  };
  const links = new ComputerLinks({
    config: extra.config ?? config(),
    home,
    computerHome: join(home, 'computer'),
    platform: 'linux',
    tmpDir: join(home, 'tmp'),
    user: 'ada',
    hostname: 'box',
    system,
    log: (line) => lines.push(line),
    limits: { pingMs: 50, ...(extra.limits ?? {}) },
    portLimits: { dropAfterMs: 100, probeTries: 0 },
    streamLimits: { linkWaitMs: extra.linkWaitMs ?? 400 },
  });
  cleanups.push(() => links.closeAll('test over'));
  const open = () =>
    links.open({ sessionId: 'ses_1', projectId: 'prj_1', runtimeUrl: `${daemon.url}/v1/p/ext-1/8000`, ticket: 'T'.repeat(43), sessionTitle: 'Dev server' });
  return { daemon, links, launched, lines, opened, open };
}

/** Links, then offers sandbox port `port`; resolves once it is forwarded. */
async function forwarded(s: ReturnType<typeof setup>, port: number): Promise<number> {
  s.open();
  await until(() => s.daemon.last()?.frames.some((f) => f.kind === ComputerFrameKind.HELLO) === true);
  s.daemon.last().ports([{ port, name: 'node' }]);
  await until(() => s.daemon.last().forwarded.at(-1)?.some((f) => f.port === port) === true);
  return s.daemon.last().forwarded.at(-1)!.find((f) => f.port === port)!.local;
}

// ── Ports over the link ─────────────────────────────────────────────────────

describe('sandbox ports on this computer', () => {
  test('PORTS binds the port here and answers FORWARDED; status lists it', async () => {
    const s = setup();
    const port = await freePort();
    const local = await forwarded(s, port);
    expect(local).toBe(port);
    expect(s.links.list()[0]!.ports).toEqual([{ port, local: port, name: 'node' }]);
    const client = await connect(local);
    await until(() => s.daemon.last().opened().length === 1);
    expect(s.daemon.last().opened()[0]!.id % 2).toBe(1);
    expect(s.daemon.last().opened()[0]!.port).toBe(port);
    client.destroy();
  });

  test('3 MiB from this computer to the sandbox stops at the window until granted, byte-exact; 3 MiB back', async () => {
    const s = setup();
    const port = await freePort();
    const local = await forwarded(s, port);
    const conn = s.daemon.last();
    conn.autoGrant = false;
    const up = randomBytes(3 * 1024 * 1024);
    const client = await connect(local);
    const back: Buffer[] = [];
    let clientEnded = false;
    client.on('data', (chunk) => back.push(chunk));
    client.on('end', () => (clientEnded = true));
    client.write(up);

    await until(() => conn.opened().length === 1);
    const id = conn.opened()[0]!.id;
    await until(() => conn.stream(id).received === COMPUTER_STREAM_WINDOW);
    await Bun.sleep(200);
    expect(conn.stream(id).received).toBe(COMPUTER_STREAM_WINDOW); // never past the credit
    expect(conn.frames.filter((f) => f.kind === ComputerFrameKind.STREAM_DATA).every((f) => f.body.length <= COMPUTER_STREAM_CHUNK)).toBe(true);
    conn.grant(id, 1024 * 1024);
    await until(() => conn.stream(id).received === 2 * COMPUTER_STREAM_WINDOW);
    await Bun.sleep(100);
    expect(conn.stream(id).received).toBe(2 * COMPUTER_STREAM_WINDOW);
    conn.grant(id, 1024 * 1024);
    await until(() => conn.stream(id).received === up.length);
    expect(conn.received(id).equals(up)).toBe(true);

    const down = randomBytes(3 * 1024 * 1024);
    await conn.write(id, down);
    conn.end(id);
    await until(() => clientEnded);
    expect(Buffer.concat(back).equals(down)).toBe(true);
    expect(conn.stream(id).windowsFromComputer).toBeGreaterThanOrEqual(down.length - COMPUTER_STREAM_WINDOW);
    await until(() => conn.stream(id).ended); // the client closed after the END: this side's END follows
  });

  test('a stream from the sandbox reaches this computer\'s localhost: 2 MiB echoed byte-exact both ways', async () => {
    const s = setup();
    const echo = await echoServer();
    s.open();
    await until(() => s.daemon.last()?.frames.some((f) => f.kind === ComputerFrameKind.HELLO) === true);
    const conn = s.daemon.last();
    const data = randomBytes(2 * 1024 * 1024 + 123);
    conn.open(2, echo.port);
    await conn.write(2, data);
    await until(() => conn.stream(2).received === data.length, 8_000);
    conn.end(2);
    expect(conn.received(2).equals(data)).toBe(true);
    expect(conn.stream(2).windowsFromComputer).toBeGreaterThanOrEqual(data.length - COMPUTER_STREAM_WINDOW);
    expect(s.lines.some((l) => l.includes(`localhost:${echo.port}`))).toBe(true);
    expect(s.launched).toEqual([]); // the log line only, no notification
  });

  test('a reset travels both ways', async () => {
    const s = setup();
    const port = await freePort();
    const local = await forwarded(s, port);
    const conn = s.daemon.last();
    const first = await connect(local);
    let closed = false;
    first.on('close', () => (closed = true));
    first.on('error', () => {});
    await until(() => conn.opened().length === 1);
    conn.reset(conn.opened()[0]!.id);
    await until(() => closed);

    const second = await connect(local);
    await until(() => conn.opened().length === 2);
    second.resetAndDestroy();
    const id = conn.opened()[1]!.id;
    await until(() => conn.stream(id).reset !== null);
  });

  test('a stream to one of this computer\'s forwarded ports is refused (a loop)', async () => {
    const s = setup();
    const port = await freePort();
    const local = await forwarded(s, port);
    const conn = s.daemon.last();
    conn.open(2, local);
    await until(() => conn.stream(2).reset !== null);
    expect(conn.stream(2).reset!.message).toContain('loop');
  });

  test('with the shell switch off here, a stream to localhost is refused', async () => {
    const s = setup({ config: config({ enabledCapabilities: ['filesystem', 'desktop'] }) });
    const echo = await echoServer();
    s.open();
    await until(() => s.daemon.last()?.frames.some((f) => f.kind === ComputerFrameKind.HELLO) === true);
    const conn = s.daemon.last();
    conn.open(2, echo.port);
    await until(() => conn.stream(2).reset !== null);
    expect(conn.stream(2).reset!.message).toContain('shell');
    expect(echo.sockets).toHaveLength(0);
  });

  test('nothing listening here: the stream is reset', async () => {
    const s = setup();
    const port = await freePort();
    s.open();
    await until(() => s.daemon.last()?.frames.some((f) => f.kind === ComputerFrameKind.HELLO) === true);
    const conn = s.daemon.last();
    conn.open(2, port);
    await until(() => conn.stream(2).reset !== null, 12_000);
  }, 15_000);
});

// ── The link drops ──────────────────────────────────────────────────────────

describe('when the link drops', () => {
  test('listeners stay bound; a connection in the gap waits for the redial and goes through; FORWARDED is sent again', async () => {
    // The first redial is 300 ms after the drop: a loaded machine needs more than 400 ms.
    const s = setup({ linkWaitMs: 5_000 });
    const port = await freePort();
    const local = await forwarded(s, port);
    const first = s.daemon.last();
    first.ws.close(1011, 'restart');
    // The server's close callback can precede the computer receiving the close.
    // Enter the gap only once the computer reports that it is redialing.
    await until(() => s.links.list()[0]?.state === 'waiting');
    const client = await connect(local); // still bound
    await until(() => s.daemon.conns.length === 2);
    const second = s.daemon.last();
    await until(() => second.opened().length === 1);
    expect(second.opened()[0]!.port).toBe(port);
    expect(second.forwarded.at(-1)).toEqual([{ port, local }]);
    client.destroy();
  });

  test('a connection in the gap is refused when the link does not come back in time', async () => {
    let refuse = false;
    const s = setup({ refuseWith: () => (refuse ? 503 : null) });
    const port = await freePort();
    const local = await forwarded(s, port);
    refuse = true;
    s.daemon.last().ws.close(1011, 'down');
    await Bun.sleep(50);
    const client = await connect(local);
    let closedAt = 0;
    const started = Date.now();
    client.on('close', () => (closedAt = Date.now()));
    client.on('error', () => {});
    await until(() => closedAt > 0);
    expect(closedAt - started).toBeGreaterThanOrEqual(350);
  });
});

// ── Idle ────────────────────────────────────────────────────────────────────

describe('the idle rule', () => {
  test('a link with forwarded ports is never idle; once they are gone it closes', async () => {
    const s = setup({ limits: { idleMs: 200, pingMs: 30 } });
    const port = await freePort();
    await forwarded(s, port);
    const conn = s.daemon.last();
    await Bun.sleep(600);
    expect(conn.closed).toBeNull();
    conn.ports([]);
    await until(() => conn.closed !== null, 3_000);
    expect(conn.closed).toBe(1000);
  });
});

// ── open with a localhost URL ───────────────────────────────────────────────

describe('open with a sandbox localhost URL', () => {
  test('opens this computer\'s forwarded port', async () => {
    const s = setup();
    const port = await freePort();
    const blocker = createServer();
    await listenServer(blocker, port); // taken here: the forward shifts
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const local = await forwarded(s, port);
    expect(local).not.toBe(port);
    const conn = s.daemon.last();
    conn.send(ComputerFrameKind.REQUEST, 7, encodeComputerMessage({ op: 'open', url: `http://127.0.0.1:${port}/app?x=1` }));
    await until(() => conn.frames.some((f) => f.kind === ComputerFrameKind.RESPONSE && f.id === 7));
    const response = conn.frames.find((f) => f.kind === ComputerFrameKind.RESPONSE && f.id === 7)!;
    expect(decodeComputerMessage(response.body)!.json).toEqual({ ok: true, result: {} });
    expect(s.opened).toEqual([`xdg-open http://localhost:${local}/app?x=1`]);
  });
});

// ── Flow control, unit ──────────────────────────────────────────────────────

describe('the stream window', () => {
  test('a sandbox that sends past the credit is reset', async () => {
    const echo = await echoServer();
    const sent: Array<{ kind: number; id: number; body?: Uint8Array }> = [];
    const mux = new StreamMux({
      send: (kind, id, body) => {
        sent.push({ kind, id, ...(body ? { body } : {}) });
        return true;
      },
      linked: () => true,
      incomingRefusal: () => null,
      onIncoming: () => {},
    });
    cleanups.push(() => mux.closeAll());
    mux.frame(ComputerFrameKind.STREAM_OPEN, 2, new TextEncoder().encode(JSON.stringify({ port: echo.port })));
    const chunk = new Uint8Array(COMPUTER_STREAM_CHUNK);
    for (let i = 0; i <= COMPUTER_STREAM_WINDOW / COMPUTER_STREAM_CHUNK; i++) mux.frame(ComputerFrameKind.STREAM_DATA, 2, chunk);
    const reset = sent.find((f) => f.kind === ComputerFrameKind.STREAM_RESET && f.id === 2);
    expect(reset).toBeDefined();
    expect(JSON.parse(new TextDecoder().decode(reset!.body)).message).toContain('window');
  });

  test('odd stream ids belong to the computer: a sandbox opening one is reset', () => {
    const sent: Array<{ kind: number; id: number }> = [];
    const mux = new StreamMux({
      send: (kind, id) => {
        sent.push({ kind, id });
        return true;
      },
      linked: () => true,
      incomingRefusal: () => null,
      onIncoming: () => {},
    });
    mux.frame(ComputerFrameKind.STREAM_OPEN, 3, new TextEncoder().encode(JSON.stringify({ port: 3000 })));
    expect(sent).toEqual([{ kind: ComputerFrameKind.STREAM_RESET, id: 3 }]);
  });
});

// ── Half-close, under Node ──────────────────────────────────────────────────

/** `n` bytes of a fixed pattern, so both processes can check them. */
function pattern(n: number, mod: number): Buffer {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = (i * 7) % mod;
  return out;
}

const HARNESS = (linksPath: string) => `
import { createConnection, createServer } from 'node:net';
import { mkdirSync } from 'node:fs';
import { ComputerLinks } from ${JSON.stringify(linksPath)};
const [url, home, sandboxPort] = process.argv.slice(2);
const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const pattern = (n, mod) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 7) % mod; return b; };
mkdirSync(home + '/computer', { recursive: true });
// This computer's own program: echoes, and ends only after the peer ends (half-open).
const echo = createServer({ allowHalfOpen: true }, (s) => { s.on('data', (c) => s.write(c)); s.on('end', () => s.end()); });
echo.listen(0, '127.0.0.1', () => say({ echo: echo.address().port }));
const config = { token: 't', tunnelId: 'tun', apiUrl: url, allowedPaths: [], blockedPaths: [], enabledCapabilities: ['filesystem', 'shell'] };
const links = new ComputerLinks({ config, home, computerHome: home + '/computer', platform: 'linux', tmpDir: home, user: 'u', hostname: 'h',
  system: { env: {}, has: () => true, run: async () => ({ code: 0, stdout: new Uint8Array() }), launch: () => {} },
  log: () => {}, portLimits: { probeTries: 0 } });
links.open({ sessionId: 'ses_node', projectId: 'p', runtimeUrl: url + '/v1/p/x/8000', ticket: 'T'.repeat(43) });
const timer = setInterval(() => {
  const port = links.list()[0]?.ports.find((p) => p.port === Number(sandboxPort));
  if (!port) return;
  clearInterval(timer);
  const client = createConnection({ port: port.local, host: '127.0.0.1', allowHalfOpen: true });
  const back = [];
  client.on('data', (c) => back.push(c));
  client.on('end', () => {
    const got = Buffer.concat(back);
    say({ back: got.equals(pattern(1024 * 1024, 253)), length: got.length });
    client.end();
  });
  client.on('connect', () => client.end(pattern(1024 * 1024, 251))); // half-close at once
}, 20);
setTimeout(() => process.exit(3), 20000);
`;

describe('half-close under Node, the runtime the agent ships on', () => {
  test('both directions: the half-closed side still receives everything', async () => {
    const node = Bun.which('node');
    expect(node).not.toBeNull();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'computer-node-')));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    await Bun.write(join(dir, 'harness.ts'), HARNESS(join(import.meta.dir, 'links.ts')));
    const built = await Bun.build({ entrypoints: [join(dir, 'harness.ts')], target: 'node', outdir: dir, naming: 'harness.mjs' });
    expect(built.success).toBe(true);

    const daemon = fakeDaemon();
    const sandboxPort = await freePort();
    const child = Bun.spawn([node!, join(dir, 'harness.mjs'), daemon.url, dir, String(sandboxPort)], { stdout: 'pipe', stderr: 'pipe' });
    cleanups.push(() => child.kill());
    const events: Array<Record<string, unknown>> = [];
    void (async () => {
      let buffered = '';
      for await (const chunk of child.stdout) {
        buffered += new TextDecoder().decode(chunk);
        let newline;
        while ((newline = buffered.indexOf('\n')) !== -1) {
          events.push(JSON.parse(buffered.slice(0, newline)));
          buffered = buffered.slice(newline + 1);
        }
      }
    })();

    await until(() => daemon.last()?.frames.some((f) => f.kind === ComputerFrameKind.HELLO) === true, 10_000);
    const conn = daemon.last();
    conn.ports([{ port: sandboxPort }]);

    // This computer → the sandbox: the client half-closes; its END arrives after the bytes; the answer still reaches it.
    await until(() => conn.opened().length === 1, 10_000);
    const up = conn.opened()[0]!.id;
    await until(() => conn.stream(up).ended, 10_000);
    expect(conn.received(up).equals(pattern(1024 * 1024, 251))).toBe(true);
    await conn.write(up, pattern(1024 * 1024, 253));
    conn.end(up);
    await until(() => events.some((e) => 'back' in e), 10_000);
    expect(events.find((e) => 'back' in e)).toEqual({ back: true, length: 1024 * 1024 });

    // The sandbox → this computer: the sandbox half-closes at once; the echo still comes back, then END.
    const echoPort = events.find((e) => 'echo' in e)!.echo as number;
    const data = pattern(1024 * 1024 + 17, 241);
    conn.open(2, echoPort);
    await conn.write(2, data);
    conn.end(2);
    await until(() => conn.stream(2).ended, 10_000);
    expect(conn.received(2).equals(data)).toBe(true);
    expect(conn.stream(2).reset).toBeNull();
  });
});

describe('access turned off on this computer', () => {
  test('the next PORTS frame stops the link and its ports close', async () => {
    const s = setup();
    const port = await freePort();
    const local = await forwarded(s, port);
    const conn = s.daemon.last();
    const { writeAccess } = await import('../access');
    writeAccess({ mode: 'off', grantedUntil: null, deniedUntil: null, keepAwake: false }, (s.links as unknown as { home: string }).home);
    conn.ports([{ port }]);
    await until(() => conn.closed !== null);
    expect(s.links.list()).toEqual([]);
    const refused = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ port: local, host: '127.0.0.1' });
      socket.once('connect', () => (socket.destroy(), resolve(false)));
      socket.once('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });
});
