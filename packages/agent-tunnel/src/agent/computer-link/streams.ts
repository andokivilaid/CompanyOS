/**
 * TCP streams over one computer link.
 *
 * A stream is one TCP connection. This computer opens odd ids: a program
 * here connected to a forwarded port, carried to the sandbox's port. The
 * sandbox opens even ids: a program there connected to this computer's
 * `localhost`.
 *
 * Flow control: each side sends at most `COMPUTER_STREAM_WINDOW` bytes before
 * the receiver's first STREAM_WINDOW, and then only what the receiver
 * grants. This computer grants as the local socket drains, and resets a
 * stream whose sender goes past its credit. STREAM_END is a half-close;
 * STREAM_RESET ends the stream at once. A link that drops ends every stream
 * (no resume); a connection that arrives while the link redials waits up to
 * `linkWaitMs` for it.
 */
import { createConnection, type Socket } from 'node:net';

import {
  COMPUTER_STREAM_CHUNK,
  COMPUTER_STREAM_WINDOW,
  ComputerFrameKind,
  parseComputerStreamOpen,
} from '../../shared/computer-link';
import type { LinkTimers } from './client';

export interface StreamLimits {
  /** A connection that arrives while the link is down waits this long for it. */
  linkWaitMs: number;
  /** Each connect to this computer's loopback (127.0.0.1, then ::1). */
  connectTimeoutMs: number;
  /** Granted credit is sent once this much is pending, or when the local socket drained. */
  grantEveryBytes: number;
}

export const DEFAULT_STREAM_LIMITS: StreamLimits = {
  linkWaitMs: 5_000,
  connectTimeoutMs: 5_000,
  grantEveryBytes: COMPUTER_STREAM_CHUNK,
};

export interface StreamMuxOptions {
  /** Sends one frame on the link; false when the link is down. */
  send: (kind: ComputerFrameKind, id: number, body?: Uint8Array) => boolean;
  linked: () => boolean;
  /** Why a sandbox stream to this computer's `port` is refused, or null. */
  incomingRefusal: (port: number) => string | null;
  /** A sandbox stream reached this computer's `port`. */
  onIncoming: (port: number) => void;
  timers?: Pick<LinkTimers, 'setTimeout' | 'clearTimeout'>;
  limits?: Partial<StreamLimits>;
}

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));

function u32(n: number): Uint8Array {
  const body = new Uint8Array(4);
  new DataView(body.buffer).setUint32(0, n >>> 0, false);
  return body;
}

interface Stream {
  id: number;
  port: number;
  socket: Socket | null;
  /** Bytes this side may still send. */
  credit: number;
  /** Bytes the peer may still send this side. */
  budget: number;
  /** Granted to the peer but not sent yet. */
  pendingGrant: number;
  /** Read from the local socket, not sent yet. */
  out: Buffer[];
  /** Arrived before the local socket connected. */
  early: Buffer[];
  localEnded: boolean;
  endSent: boolean;
  remoteEnded: boolean;
  closed: boolean;
}

export class StreamMux {
  private readonly options: StreamMuxOptions;
  private readonly limits: StreamLimits;
  private readonly timers: Pick<LinkTimers, 'setTimeout' | 'clearTimeout'>;
  private readonly streams = new Map<number, Stream>();
  private readonly waiting = new Set<{ port: number; socket: Socket; timer: unknown }>();
  private nextId = 1;

  constructor(options: StreamMuxOptions) {
    this.options = options;
    this.limits = { ...DEFAULT_STREAM_LIMITS, ...options.limits };
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }

  /** Open streams and connections waiting for the link. */
  count(): number {
    return this.streams.size + this.waiting.size;
  }

  /** A connection to a forwarded port here (paused): carry it to `port` in the sandbox. */
  carry(port: number, socket: Socket): void {
    socket.on('error', () => {});
    if (this.options.linked()) return this.openOutgoing(port, socket);
    const entry = {
      port,
      socket,
      timer: this.timers.setTimeout(() => {
        this.waiting.delete(entry);
        // Refused (RST): a client that half-closed would wait forever on a FIN.
        if (typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy();
        else socket.destroy();
      }, this.limits.linkWaitMs),
    };
    this.waiting.add(entry);
    socket.once('close', () => {
      this.timers.clearTimeout(entry.timer);
      this.waiting.delete(entry);
    });
  }

  /** The link is up: connections that waited for it go through. */
  linkUp(): void {
    for (const entry of [...this.waiting]) {
      this.waiting.delete(entry);
      this.timers.clearTimeout(entry.timer);
      if (!entry.socket.destroyed) this.openOutgoing(entry.port, entry.socket);
    }
  }

  /** The link dropped: every stream ends (no resume). Waiting connections keep waiting. */
  linkDown(): void {
    for (const stream of [...this.streams.values()]) this.finish(stream, true);
  }

  closeAll(): void {
    this.linkDown();
    for (const entry of [...this.waiting]) {
      this.timers.clearTimeout(entry.timer);
      entry.socket.destroy();
    }
    this.waiting.clear();
  }

  frame(kind: number, id: number, body: Uint8Array): void {
    if (kind === ComputerFrameKind.STREAM_OPEN) return this.openIncoming(id, body);
    const stream = this.streams.get(id);
    if (!stream) return;
    switch (kind) {
      case ComputerFrameKind.STREAM_DATA:
        return this.receive(stream, body);
      case ComputerFrameKind.STREAM_END:
        stream.remoteEnded = true;
        if (stream.socket && stream.early.length === 0) stream.socket.end();
        return this.maybeDone(stream);
      case ComputerFrameKind.STREAM_RESET:
        return this.finish(stream, true);
      case ComputerFrameKind.STREAM_WINDOW:
        if (body.byteLength < 4) return this.reset(stream, 'EINVAL', 'bad window frame');
        stream.credit += new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, false);
        return this.pump(stream);
      default:
        return;
    }
  }

  // ── Opening ──

  private newStream(id: number, port: number, socket: Socket | null): Stream {
    const stream: Stream = {
      id,
      port,
      socket,
      credit: COMPUTER_STREAM_WINDOW,
      budget: COMPUTER_STREAM_WINDOW,
      pendingGrant: 0,
      out: [],
      early: [],
      localEnded: false,
      endSent: false,
      remoteEnded: false,
      closed: false,
    };
    this.streams.set(id, stream);
    return stream;
  }

  private openOutgoing(port: number, socket: Socket): void {
    const id = this.nextId;
    this.nextId = this.nextId >= 0x7ffffffd ? 1 : this.nextId + 2;
    const stream = this.newStream(id, port, socket);
    if (!this.options.send(ComputerFrameKind.STREAM_OPEN, id, json({ port }))) {
      this.streams.delete(id);
      socket.destroy();
      return;
    }
    this.attach(stream, socket);
    socket.resume();
  }

  private openIncoming(id: number, body: Uint8Array): void {
    const refuse = (message: string) => this.options.send(ComputerFrameKind.STREAM_RESET, id, json({ code: 'ECONNREFUSED', message }));
    if (id % 2 !== 0 || this.streams.has(id)) {
      this.options.send(ComputerFrameKind.STREAM_RESET, id);
      return;
    }
    let open = null;
    try {
      open = parseComputerStreamOpen(JSON.parse(new TextDecoder().decode(body)));
    } catch {}
    if (!open) {
      refuse('malformed stream open');
      return;
    }
    const refusal = this.options.incomingRefusal(open.port);
    if (refusal) {
      refuse(refusal);
      return;
    }
    const stream = this.newStream(id, open.port, null);
    void this.connectLocal(open.port).then((socket) => {
      if (stream.closed || this.streams.get(id) !== stream) {
        socket?.destroy();
        return;
      }
      if (!socket) return this.reset(stream, 'ECONNREFUSED', `nothing answers on localhost:${open.port} on this computer`);
      stream.socket = socket;
      this.attach(stream, socket);
      this.options.onIncoming(open.port);
      for (const chunk of stream.early.splice(0)) this.writeLocal(stream, chunk);
      if (stream.remoteEnded) socket.end();
    });
  }

  /** 127.0.0.1, then ::1, each within `connectTimeoutMs`. */
  private async connectLocal(port: number): Promise<Socket | null> {
    for (const host of ['127.0.0.1', '::1']) {
      const socket = await new Promise<Socket | null>((resolve) => {
        const socket = createConnection({ port, host, allowHalfOpen: true });
        const timer = this.timers.setTimeout(() => {
          socket.destroy();
          resolve(null);
        }, this.limits.connectTimeoutMs);
        socket.once('connect', () => {
          this.timers.clearTimeout(timer);
          socket.removeAllListeners('error');
          resolve(socket);
        });
        socket.once('error', () => {
          this.timers.clearTimeout(timer);
          resolve(null);
        });
      });
      if (socket) return socket;
    }
    return null;
  }

  // ── Carrying ──

  private attach(stream: Stream, socket: Socket): void {
    socket.on('data', (chunk: Buffer) => {
      stream.out.push(chunk);
      this.pump(stream);
    });
    socket.on('end', () => {
      stream.localEnded = true;
      this.pump(stream);
    });
    socket.on('error', (error: NodeJS.ErrnoException) => this.reset(stream, error.code ?? 'EIO', error.message));
    socket.on('close', () => {
      if (stream.closed) return;
      if (stream.endSent && stream.remoteEnded) return this.finish(stream, false);
      this.reset(stream, 'ECONNRESET', 'the connection on this computer closed');
    });
  }

  /** Sends what the credit allows; pauses the local socket while anything waits. */
  private pump(stream: Stream): void {
    if (stream.closed) return;
    while (stream.out.length > 0 && stream.credit > 0) {
      const head = stream.out[0]!;
      const n = Math.min(head.length, COMPUTER_STREAM_CHUNK, stream.credit);
      if (!this.options.send(ComputerFrameKind.STREAM_DATA, stream.id, head.subarray(0, n))) return;
      stream.credit -= n;
      if (n === head.length) stream.out.shift();
      else stream.out[0] = head.subarray(n);
    }
    const socket = stream.socket;
    if (socket && !socket.destroyed) {
      if (stream.out.length > 0) socket.pause();
      else if (!stream.localEnded) socket.resume();
    }
    if (stream.localEnded && stream.out.length === 0 && !stream.endSent) {
      stream.endSent = true;
      this.options.send(ComputerFrameKind.STREAM_END, stream.id);
      this.maybeDone(stream);
    }
  }

  private receive(stream: Stream, bytes: Uint8Array): void {
    if (bytes.byteLength > stream.budget) return this.reset(stream, 'EPROTO', 'the sender went past the stream window');
    stream.budget -= bytes.byteLength;
    const chunk = Buffer.from(bytes);
    if (!stream.socket) {
      stream.early.push(chunk);
      return;
    }
    this.writeLocal(stream, chunk);
  }

  private writeLocal(stream: Stream, chunk: Buffer): void {
    const socket = stream.socket!;
    socket.write(chunk, (error) => {
      if (error || stream.closed) return;
      stream.pendingGrant += chunk.length;
      if (stream.pendingGrant >= this.limits.grantEveryBytes || socket.writableLength === 0) {
        const n = stream.pendingGrant;
        stream.pendingGrant = 0;
        stream.budget += n;
        this.options.send(ComputerFrameKind.STREAM_WINDOW, stream.id, u32(n));
      }
    });
  }

  private maybeDone(stream: Stream): void {
    if (stream.endSent && stream.remoteEnded && stream.socket?.destroyed) this.finish(stream, false);
  }

  private reset(stream: Stream, code: string, message: string): void {
    if (stream.closed) return;
    this.options.send(ComputerFrameKind.STREAM_RESET, stream.id, json({ code, message }));
    this.finish(stream, true);
  }

  private finish(stream: Stream, abort: boolean): void {
    if (stream.closed) return;
    stream.closed = true;
    this.streams.delete(stream.id);
    const socket = stream.socket;
    if (socket && !socket.destroyed) {
      if (abort && typeof socket.resetAndDestroy === 'function') socket.resetAndDestroy();
      else socket.destroy();
    }
  }
}
