/**
 * TCP streams over the computer link: one stream is one TCP connection.
 *
 * - The computer opens odd ids: a connection to a sandbox port it forwards on
 *   its `localhost`. The daemon connects to `127.0.0.1:<port>` (then `::1`)
 *   and refuses a port it does not offer (`not_offered`).
 * - The daemon opens even ids: a connection to `kortixd local port <n>` in
 *   the sandbox, to the computer's `localhost:<n>`.
 *
 * Flow control: each side sends at most `COMPUTER_STREAM_WINDOW` bytes before
 * the first STREAM_WINDOW, then only what the receiver grants. The daemon
 * grants back what it has written into the local socket, in `GRANT_STEP`
 * steps, and pauses a local socket while it has no credit. STREAM_END is a
 * half-close, STREAM_RESET destroys the connection.
 */
import { createConnection, type Socket } from 'node:net'
import {
  COMPUTER_STREAM_CHUNK,
  COMPUTER_STREAM_WINDOW,
  ComputerFrameKind,
  parseComputerStreamOpen,
  type ComputerFrame,
} from '@kortix/api-contract/computer-link'
import type { ComputerLink } from './link'

/** The daemon grants credit back in steps of this many bytes. */
export const GRANT_STEP = 256 * 1024
export const CONNECT_TIMEOUT_MS = 5_000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type StreamResetCode = 'not_offered' | 'connect_failed' | 'closed' | 'socket_error' | 'bad_stream' | 'window_exceeded' | 'no_link'

interface Stream {
  id: number
  port: number
  socket: Socket | null
  /** Bytes from the computer that arrived before the socket connected. */
  early: Uint8Array[]
  /** Bytes the daemon may still send to the computer. */
  credit: number
  /** Local bytes waiting for credit. */
  queue: Uint8Array[]
  localEnded: boolean
  endSent: boolean
  remoteEnded: boolean
  received: number
  drained: number
  granted: number
  done: boolean
}

export interface StreamMux {
  /** Carry a local connection to `port` on the computer's localhost. False (socket destroyed) when no computer is linked. */
  openToComputer(socket: Socket, port: number): boolean
  /** Open streams now. */
  count(): number
  stop(): void
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n >>> 0, false)
  return out
}

function connect(port: number, host: string, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ port, host, allowHalfOpen: true })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`timed out after ${timeoutMs / 1000} s`))
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.removeAllListeners('error')
      resolve(socket)
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

export function createStreamMux(link: ComputerLink, opts: { isOffered(port: number): boolean; connectTimeoutMs?: number }): StreamMux {
  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const streams = new Map<number, Stream>()
  let nextEven = 2

  const newStream = (id: number, port: number, socket: Socket | null): Stream => ({
    id,
    port,
    socket,
    early: [],
    credit: COMPUTER_STREAM_WINDOW,
    queue: [],
    localEnded: false,
    endSent: false,
    remoteEnded: false,
    received: 0,
    drained: 0,
    granted: 0,
    done: false,
  })

  /**
   * The stream is over. `destroy` drops the connection; a stream both sides
   * ended keeps its socket until the bytes already written are out.
   */
  function finish(stream: Stream, destroy = true): void {
    if (stream.done) return
    stream.done = true
    streams.delete(stream.id)
    if (destroy) stream.socket?.destroy()
  }

  function reset(stream: Stream, code: StreamResetCode, message: string): void {
    if (stream.done) return
    link.send(ComputerFrameKind.STREAM_RESET, stream.id, encoder.encode(JSON.stringify({ code, message })))
    finish(stream)
  }

  /** Send queued local bytes while there is credit; pause the socket while there is none. */
  function flush(stream: Stream): void {
    while (stream.queue.length > 0 && stream.credit > 0) {
      const head = stream.queue[0]!
      const n = Math.min(head.byteLength, stream.credit, COMPUTER_STREAM_CHUNK)
      if (!link.send(ComputerFrameKind.STREAM_DATA, stream.id, head.subarray(0, n))) return finish(stream)
      stream.credit -= n
      if (n === head.byteLength) stream.queue.shift()
      else stream.queue[0] = head.subarray(n)
    }
    if (stream.queue.length > 0) {
      stream.socket?.pause()
      return
    }
    if (stream.localEnded && !stream.endSent) {
      stream.endSent = true
      link.send(ComputerFrameKind.STREAM_END, stream.id)
      if (stream.remoteEnded) finish(stream, false)
      return
    }
    stream.socket?.resume()
  }

  function grant(stream: Stream, n: number): void {
    stream.drained += n
    const owed = stream.drained - stream.granted
    if (owed >= GRANT_STEP && !stream.done) {
      stream.granted = stream.drained
      link.send(ComputerFrameKind.STREAM_WINDOW, stream.id, u32(owed))
    }
  }

  function write(stream: Stream, bytes: Uint8Array): void {
    stream.socket!.write(bytes, () => grant(stream, bytes.byteLength))
  }

  function attach(stream: Stream, socket: Socket): void {
    stream.socket = socket
    socket.on('data', (chunk: Buffer) => {
      if (stream.done) return
      stream.queue.push(new Uint8Array(chunk))
      flush(stream)
    })
    socket.on('end', () => {
      stream.localEnded = true
      flush(stream)
    })
    socket.on('error', (err) => reset(stream, 'socket_error', err.message))
    socket.on('close', () => {
      if (stream.done) return
      if (stream.endSent && stream.remoteEnded) return finish(stream, false)
      reset(stream, 'closed', 'the connection in the sandbox closed')
    })
    for (const bytes of stream.early.splice(0)) write(stream, bytes)
    if (stream.remoteEnded) socket.end()
  }

  async function openFromComputer(id: number, body: Uint8Array): Promise<void> {
    let open: ReturnType<typeof parseComputerStreamOpen> = null
    try {
      open = parseComputerStreamOpen(JSON.parse(decoder.decode(body)))
    } catch {}
    const refuse = (code: StreamResetCode, message: string) =>
      link.send(ComputerFrameKind.STREAM_RESET, id, encoder.encode(JSON.stringify({ code, message })))
    if (id % 2 !== 1 || streams.has(id) || !open) return void refuse('bad_stream', 'a stream from the computer has a new odd id and a port')
    if (!opts.isOffered(open.port)) return void refuse('not_offered', `port ${open.port} is not offered by this sandbox`)
    const stream = newStream(id, open.port, null)
    streams.set(id, stream)
    let socket: Socket | null = null
    let lastError = ''
    for (const host of ['127.0.0.1', '::1']) {
      try {
        socket = await connect(open.port, host, connectTimeoutMs)
        break
      } catch (err) {
        lastError = (err as Error).message
      }
    }
    if (stream.done) {
      socket?.destroy()
      return
    }
    if (!socket) return reset(stream, 'connect_failed', `nothing answers on port ${open.port} in the sandbox (${lastError})`)
    attach(stream, socket)
  }

  function onFrame(frame: ComputerFrame): void {
    if (frame.kind === ComputerFrameKind.STREAM_OPEN) return void openFromComputer(frame.id, frame.body)
    const stream = streams.get(frame.id)
    if (!stream) return
    switch (frame.kind) {
      case ComputerFrameKind.STREAM_DATA: {
        if (stream.remoteEnded) return
        stream.received += frame.body.byteLength
        if (stream.received > stream.granted + COMPUTER_STREAM_WINDOW) return reset(stream, 'window_exceeded', 'the computer sent past its window')
        if (stream.socket) write(stream, frame.body)
        else stream.early.push(frame.body)
        return
      }
      case ComputerFrameKind.STREAM_END:
        stream.remoteEnded = true
        if (stream.socket) stream.socket.end()
        if (stream.endSent) finish(stream, false)
        return
      case ComputerFrameKind.STREAM_RESET:
        return finish(stream)
      case ComputerFrameKind.STREAM_WINDOW:
        if (frame.body.byteLength !== 4) return
        stream.credit += new DataView(frame.body.buffer, frame.body.byteOffset, 4).getUint32(0, false)
        return flush(stream)
      default:
        return
    }
  }

  const unsubscribeFrame = link.onFrame(onFrame)
  // A link that ends takes its streams with it: their connections close in the sandbox.
  const unsubscribeDown = link.onDown(() => {
    for (const stream of [...streams.values()]) finish(stream)
  })

  return {
    openToComputer(socket, port) {
      if (!link.linked()) {
        socket.destroy()
        return false
      }
      const id = nextEven
      nextEven = nextEven >= 0xfffffffe ? 2 : nextEven + 2
      const stream = newStream(id, port, null)
      streams.set(id, stream)
      if (!link.send(ComputerFrameKind.STREAM_OPEN, id, encoder.encode(JSON.stringify({ port })))) {
        finish(stream)
        socket.destroy()
        return false
      }
      attach(stream, socket)
      return true
    },
    count: () => streams.size,
    stop() {
      unsubscribeFrame()
      unsubscribeDown()
      for (const stream of [...streams.values()]) finish(stream)
    },
  }
}
