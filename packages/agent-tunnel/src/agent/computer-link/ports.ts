/**
 * A session's ports on this computer's `localhost`.
 *
 * The sandbox reports its listening ports (PORTS). For each one this
 * computer listens on `127.0.0.1` and `::1` and carries every connection to
 * the sandbox's port as a stream. The local number:
 *
 * 1. the same number, when nothing here answers on it (both loopbacks are
 *    probed first, so a program already listening is never shadowed);
 * 2. else the number this session got last time (`<home>/ports.json`);
 * 3. else `port + 1` … `port + COMPUTER_PORT_SHIFT_TRIES`, remembered.
 *
 * Sessions share this computer: the first to claim a number keeps it, and
 * the others shift. Every 5 s a shifted port moves back to its own number
 * once that is free (the new listener opens before the old one closes). A
 * port that leaves the list closes after 2 s. The sandbox hears every change
 * (FORWARDED).
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

import { COMPUTER_PORT_MIN, COMPUTER_PORT_SHIFT_TRIES, type ComputerPort } from '../../shared/computer-link';
import type { LinkTimers } from './client';

export interface PortLimits {
  /** A port that leaves the sandbox's list closes after this long. */
  dropAfterMs: number;
  /** How often a shifted port tries its own number again. */
  returnEveryMs: number;
  /** A connect that answers within this long means the number is taken here. */
  busyProbeMs: number;
  /** HTTP probe: tries, the wait between them, and each try's limit. */
  probeTries: number;
  probeEveryMs: number;
  probeTimeoutMs: number;
}

export const DEFAULT_PORT_LIMITS: PortLimits = {
  dropAfterMs: 2_000,
  returnEveryMs: 5_000,
  busyProbeMs: 200,
  probeTries: 6,
  probeEveryMs: 5_000,
  probeTimeoutMs: 4_000,
};

/** Never probed with HTTP: a database answers a stray request with an error in its log. */
const DATABASE_PORTS = new Set([5432, 3306, 6379, 27017]);

export function isDatabasePort(port: number): boolean {
  return DATABASE_PORTS.has(port);
}

export type PortProtocol = 'http' | 'tcp' | 'unknown';

const realTimers: LinkTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

// ── Shared state: who holds which number here ───────────────────────────────

/** The local numbers every linked session holds now. The first claim keeps a number. */
export class LocalPortRegistry {
  private readonly claims = new Map<number, string>();

  claim(local: number, owner: string): boolean {
    if (this.claims.has(local)) return false;
    this.claims.set(local, owner);
    return true;
  }

  release(local: number, owner: string): void {
    if (this.claims.get(local) === owner) this.claims.delete(local);
  }

  /** A local number one of this computer's forwards listens on (for any session). */
  isForwarded(local: number): boolean {
    return this.claims.has(local);
  }
}

interface MemoryFile {
  sessions: Record<string, { at: number; ports: Record<string, number> }>;
}

const MAX_REMEMBERED_SESSIONS = 200;

/** `<home>/ports.json`: each session's shifted numbers. */
export class PortMemory {
  private readonly file: string;
  private data: MemoryFile;

  constructor(private readonly home: string) {
    this.file = join(home, 'ports.json');
    this.data = this.load();
  }

  recall(sessionId: string, port: number): number | undefined {
    return this.data.sessions[sessionId]?.ports[String(port)];
  }

  /** Every number this session remembers, by sandbox port. */
  remembered(sessionId: string): Map<number, number> {
    const ports = this.data.sessions[sessionId]?.ports ?? {};
    return new Map(Object.entries(ports).map(([port, local]) => [Number(port), local]));
  }

  remember(sessionId: string, port: number, local: number): void {
    const entry = (this.data.sessions[sessionId] ??= { at: Date.now(), ports: {} });
    if (entry.ports[String(port)] === local) return;
    entry.ports[String(port)] = local;
    entry.at = Date.now();
    const ids = Object.keys(this.data.sessions);
    if (ids.length > MAX_REMEMBERED_SESSIONS) {
      ids.sort((a, b) => this.data.sessions[a]!.at - this.data.sessions[b]!.at);
      for (const id of ids.slice(0, ids.length - MAX_REMEMBERED_SESSIONS)) delete this.data.sessions[id];
    }
    this.save();
  }

  private load(): MemoryFile {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<MemoryFile>;
      return {
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      };
    } catch {
      return { sessions: {} };
    }
  }

  private save(): void {
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {}
      renameSync(tmp, this.file);
    } catch {
      // A port memory that cannot be written only costs a different number next time.
    }
  }
}

// ── Loopback helpers ────────────────────────────────────────────────────────

/** Something here answers on `port` on either loopback (a wildcard listener included). */
function answers(port: number, host: string, waitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    const done = (result: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(false), waitMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function listenOn(server: Server, port: number, host: string): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException) => resolve(error);
    server.once('error', onError);
    server.listen({ port, host, exclusive: true, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => {
      server.off('error', onError);
      resolve(null);
    });
  });
}

/** Stops accepting at once. Connections already carried stay open until they end. */
const closeServer = (server: Server): Promise<void> => {
  server.close();
  return Promise.resolve();
};

/**
 * `HEAD /` through this computer's listener (and so through the link to the
 * sandbox's port). A server that speaks first is not HTTP.
 */
export function probeHttpPort(local: number, timeoutMs = DEFAULT_PORT_LIMITS.probeTimeoutMs): Promise<PortProtocol> {
  return new Promise((resolve) => {
    const socket = createConnection({ port: local, host: '127.0.0.1' });
    let got = Buffer.alloc(0);
    let sent = false;
    const finish = (result: PortProtocol) => {
      clearTimeout(deadline);
      clearTimeout(greeting);
      socket.destroy();
      resolve(result);
    };
    const deadline = setTimeout(() => finish(got.length ? 'tcp' : 'unknown'), timeoutMs);
    let greeting: ReturnType<typeof setTimeout> | undefined;
    socket.once('connect', () => {
      greeting = setTimeout(() => {
        sent = true;
        socket.write(`HEAD / HTTP/1.1\r\nHost: localhost:${local}\r\nUser-Agent: kortix-agent-tunnel-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
      }, 150);
    });
    socket.on('data', (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (got.length >= 5) finish(got.subarray(0, 5).toString('latin1') === 'HTTP/' && sent ? 'http' : 'tcp');
    });
    socket.once('error', () => finish(got.length ? 'tcp' : 'unknown'));
    socket.once('close', () => finish(got.length ? 'tcp' : 'unknown'));
  });
}

// ── One session's forwards ──────────────────────────────────────────────────

/** A sandbox port on this computer's `localhost`. */
export interface ForwardedPort {
  port: number;
  local: number;
  name?: string;
  /** It answers HTTP: a browser opens it. */
  web?: true;
}

export interface PortsOptions {
  sessionId: string;
  registry: LocalPortRegistry;
  memory: PortMemory;
  /** A connection to a forwarded port, paused: carry it to `port` in the sandbox. */
  onConnection: (port: number, socket: Socket) => void;
  /** The forwards changed (send FORWARDED, update the status file). */
  onChange: (forwarded: ForwardedPort[]) => void;
  log: (line: string) => void;
  timers?: LinkTimers;
  probeHttp?: (local: number) => Promise<PortProtocol>;
  limits?: Partial<PortLimits>;
}

interface Forward extends ForwardedPort {
  servers: Server[];
  dropTimer: unknown;
  probeTimer: unknown;
  probes: number;
}

export class SessionPorts {
  private readonly options: PortsOptions;
  private readonly timers: LinkTimers;
  private readonly limits: PortLimits;
  private readonly owner: string;
  private readonly forwards = new Map<number, Forward>();
  private chain: Promise<void> = Promise.resolve();
  private returnTimer: unknown;
  private lastSent = '';
  private closed = false;

  constructor(options: PortsOptions) {
    this.options = options;
    this.timers = options.timers ?? realTimers;
    this.limits = { ...DEFAULT_PORT_LIMITS, ...options.limits };
    this.owner = options.sessionId;
    this.returnTimer = this.timers.setInterval(() => void this.checkReturn(), this.limits.returnEveryMs);
  }

  forwarded(): ForwardedPort[] {
    return [...this.forwards.values()]
      .sort((a, b) => a.port - b.port)
      .map((f) => ({ port: f.port, local: f.local, ...(f.name ? { name: f.name } : {}), ...(f.web ? { web: true } : {}) }));
  }

  /** The local number for a sandbox port, when it is forwarded. */
  localFor(port: number): number | undefined {
    return this.forwards.get(port)?.local;
  }

  /** A local number one of this session's forwards listens on. */
  listening(local: number): boolean {
    return [...this.forwards.values()].some((f) => f.local === local);
  }

  count(): number {
    return this.forwards.size;
  }

  /** The sandbox's listening ports now. Resolves once every new port is bound. */
  update(ports: ComputerPort[]): Promise<void> {
    return this.serial(async () => {
      if (this.closed) return;
      const wanted = new Map(ports.filter((p) => p.port >= COMPUTER_PORT_MIN).map((p) => [p.port, p]));
      for (const forward of this.forwards.values()) {
        const entry = wanted.get(forward.port);
        if (entry) {
          if (forward.dropTimer !== null) this.timers.clearTimeout(forward.dropTimer);
          forward.dropTimer = null;
          if (entry.name) forward.name = entry.name;
        } else if (forward.dropTimer === null) {
          forward.dropTimer = this.timers.setTimeout(() => void this.serial(() => this.drop(forward)), this.limits.dropAfterMs);
        }
      }
      for (const [port, entry] of wanted) {
        if (!this.forwards.has(port)) await this.forward(port, entry.name);
      }
      this.changed();
    });
  }

  /** A shifted port whose own number is free here moves to it. */
  checkReturn(): Promise<void> {
    return this.serial(async () => {
      for (const forward of [...this.forwards.values()]) {
        if (this.closed || forward.local === forward.port || this.forwards.get(forward.port) !== forward) continue;
        const servers = await this.bindAt(forward.port, forward.port);
        if (!servers) continue;
        const old = forward.servers;
        const was = forward.local;
        forward.servers = servers;
        forward.local = forward.port;
        await Promise.all(old.map(closeServer));
        this.options.registry.release(was, this.owner);
        this.options.log(`Port ${forward.port} is on localhost:${forward.port} now (it was on localhost:${was})`);
      }
      this.changed();
    });
  }

  /** The link ended for good: every listener closes. */
  close(): Promise<void> {
    this.timers.clearInterval(this.returnTimer);
    return this.serial(async () => {
      this.closed = true;
      for (const forward of [...this.forwards.values()]) await this.drop(forward, false);
    });
  }

  private serial(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }

  private changed(): void {
    const forwarded = this.forwarded();
    const key = JSON.stringify(forwarded);
    if (key === this.lastSent) return;
    this.lastSent = key;
    this.options.onChange(forwarded);
  }

  private async drop(forward: Forward, report = true): Promise<void> {
    if (this.forwards.get(forward.port) !== forward) return;
    this.forwards.delete(forward.port);
    if (forward.dropTimer !== null) this.timers.clearTimeout(forward.dropTimer);
    if (forward.probeTimer !== null) this.timers.clearTimeout(forward.probeTimer);
    await Promise.all(forward.servers.map(closeServer));
    this.options.registry.release(forward.local, this.owner);
    this.options.log(`Port ${forward.port} closed on localhost:${forward.local}`);
    if (report) this.changed();
  }

  private async forward(port: number, name?: string): Promise<void> {
    const remembered = this.options.memory.remembered(this.options.sessionId);
    const mine = remembered.get(port);
    const othersRemembered = new Set([...remembered].filter(([p]) => p !== port).map(([, local]) => local));
    const candidates = [port];
    if (mine !== undefined && mine !== port) candidates.push(mine);
    for (let step = 1; step <= COMPUTER_PORT_SHIFT_TRIES; step++) {
      const next = port + step;
      if (next > 65535) break;
      if (!othersRemembered.has(next) && !candidates.includes(next)) candidates.push(next);
    }
    for (const local of candidates) {
      const servers = await this.bindAt(local, port);
      if (!servers) continue;
      const forward: Forward = { port, local, ...(name ? { name } : {}), servers, dropTimer: null, probeTimer: null, probes: 0 };
      this.forwards.set(port, forward);
      if (local !== port) {
        this.options.memory.remember(this.options.sessionId, port, local);
        this.options.log(`Port ${port} is on localhost:${local} (${port} is taken here)`);
      } else {
        this.options.log(`Port ${port} is on localhost:${local}`);
      }
      if (!isDatabasePort(port) && this.limits.probeTries > 0) void this.probe(forward);
      return;
    }
    this.options.log(`Port ${port}: no free port here from ${port} to ${port + COMPUTER_PORT_SHIFT_TRIES}`);
  }

  /** `local` on 127.0.0.1 and ::1 when nothing answers there. No IPv6 loopback: 127.0.0.1 alone. */
  private async bindAt(local: number, port: number): Promise<Server[] | null> {
    if (local < 1 || local > 65535 || !this.options.registry.claim(local, this.owner)) return null;
    const release = () => {
      this.options.registry.release(local, this.owner);
      return null;
    };
    const wait = this.limits.busyProbeMs;
    const [v4busy, v6busy] = await Promise.all([answers(local, '127.0.0.1', wait), answers(local, '::1', wait)]);
    if (v4busy || v6busy || this.closed) return release();
    const make = () =>
      createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => this.options.onConnection(port, socket));
    const v4 = make();
    if (await listenOn(v4, local, '127.0.0.1')) return release();
    const v6 = make();
    const error = await listenOn(v6, local, '::1');
    if (!error) return [v4, v6];
    if (error.code === 'EADDRINUSE') {
      await closeServer(v4);
      return release();
    }
    return [v4];
  }

  private async probe(forward: Forward): Promise<void> {
    forward.probeTimer = null;
    if (this.forwards.get(forward.port) !== forward) return;
    forward.probes++;
    const result = await (this.options.probeHttp ?? ((local) => probeHttpPort(local, this.limits.probeTimeoutMs)))(forward.local);
    if (this.forwards.get(forward.port) !== forward) return;
    if (result === 'http') {
      forward.web = true;
      return this.changed();
    }
    if (result === 'unknown' && forward.probes < this.limits.probeTries) {
      forward.probeTimer = this.timers.setTimeout(() => void this.probe(forward), this.limits.probeEveryMs);
    }
  }
}

// ── open: a localhost URL ───────────────────────────────────────────────────

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]'];

/**
 * A sandbox's `http(s)://localhost:N/…` (or 127.0.0.1, 0.0.0.0, [::1], [::])
 * → this computer's forwarded port for N, scheme and path kept. A port with
 * no forward, and every other URL (`localhost.evil.com`), stays as it is.
 */
export function rewriteLocalUrl(url: string, localFor: (port: number) => number | undefined): string {
  const lower = url.toLowerCase();
  const schemeLength = lower.startsWith('http://') ? 7 : lower.startsWith('https://') ? 8 : 0;
  if (!schemeLength) return url;
  const defaultPort = schemeLength === 7 ? 80 : 443;
  const host = LOOPBACK_HOSTS.find((h) => lower.startsWith(h, schemeLength));
  if (!host) return url;
  const after = url.slice(schemeLength + host.length);
  let port = defaultPort;
  let tail = after;
  if (after.startsWith(':')) {
    const digits = /^\d+/.exec(after.slice(1))?.[0] ?? '';
    port = Number(digits);
    if (!digits || port < 1 || port > 65535) return url;
    tail = after.slice(1 + digits.length);
  }
  // `localhost.evil.com`, `localhost@evil.com`: not the sandbox's localhost.
  if (tail !== '' && !['/', '?', '#'].includes(tail[0]!)) return url;
  const local = localFor(port);
  if (local === undefined) return url;
  return `${url.slice(0, schemeLength)}localhost:${local}${tail}`;
}
