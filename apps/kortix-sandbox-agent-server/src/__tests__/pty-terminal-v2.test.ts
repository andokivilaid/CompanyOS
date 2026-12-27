import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  TERMINAL_CLOSE_SUPERSEDED,
  TERMINAL_RESUME_CAPABILITY,
  TERMINAL_RING_BYTES,
  TERMINAL_WINDOW_BYTES,
  buildTerminalConnectQuery,
  parseTerminalServerMessage,
  type TerminalConnectParams,
  type TerminalServerMessage,
  type TerminalStartMessage,
} from '@kortix/api-contract/terminal'
import { KORTIX_USER_CONTEXT_HEADER } from '@/lib/kortix-api/kortix-user-context'
import { startProxy } from '@/app/server'
import { TEST_SANDBOX_TOKEN, fakeHarness, testConfig } from './helpers/daemon-test-app'

// Terminal protocol v2 at the daemon's WebSocket: byte offsets, exact resume,
// flow control, and control messages beside the byte stream.

const TEST_TOKEN = TEST_SANDBOX_TOKEN

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function signCtx(): string {
  const now = Math.floor(Date.now() / 1000)
  const payload = base64url(
    Buffer.from(
      JSON.stringify({ userId: 'user_1', sandboxId: 'sandbox_1', sandboxRole: 'owner', scopes: [], iat: now, exp: now + 60 }),
      'utf8',
    ),
  )
  return `${payload}.${base64url(createHmac('sha256', TEST_TOKEN).update(payload).digest())}`
}

const authHeaders = (): Record<string, string> => ({
  [KORTIX_USER_CONTEXT_HEADER]: signCtx(),
  'Content-Type': 'application/json',
})

function startDaemon() {
  return startProxy(testConfig({ servicePort: 0, workspace: '/tmp', sandboxToken: TEST_TOKEN }), fakeHarness(), Date.now(), {
    timeline: [],
  })
}

async function createPty(port: number, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/kortix/pty`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(200)
  return (await res.json()) as { id: string }
}

/** One protocol-v2 client: collects control messages and the byte stream. */
class Client {
  readonly messages: TerminalServerMessage[] = []
  readonly legacyText: string[] = []
  private chunks: Uint8Array[] = []
  received = 0
  closed: { code: number; reason: string } | null = null
  private waiters: Array<() => void> = []
  readonly ws: WebSocket

  constructor(port: number, id: string | null, params: Partial<TerminalConnectParams> & { client: string }) {
    const query = buildTerminalConnectQuery({ cols: 80, rows: 24, ...params })
    const path = id ? `/kortix/pty/${id}/connect` : '/kortix/pty/connect'
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${path}?${query}`, {
      headers: { [KORTIX_USER_CONTEXT_HEADER]: signCtx() },
    } as unknown as string[])
    this.ws.binaryType = 'arraybuffer'
    this.ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        const message = parseTerminalServerMessage(event.data)
        if (message) this.messages.push(message)
        else this.legacyText.push(event.data)
      } else {
        const bytes = new Uint8Array(event.data as ArrayBuffer)
        this.chunks.push(bytes)
        this.received += bytes.byteLength
      }
      this.wake()
    }
    this.ws.onclose = (event) => {
      this.closed = { code: event.code, reason: event.reason }
      this.wake()
    }
  }

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) waiter()
  }

  get bytes(): Uint8Array {
    const out = new Uint8Array(this.received)
    let at = 0
    for (const chunk of this.chunks) {
      out.set(chunk, at)
      at += chunk.byteLength
    }
    return out
  }

  get text(): string {
    return new TextDecoder().decode(this.bytes)
  }

  get start(): TerminalStartMessage {
    const start = this.messages.find((m): m is TerminalStartMessage => m.t === 'start')
    if (!start) throw new Error('no start message yet')
    return start
  }

  /** Offset of the next byte this client needs. */
  get next(): number {
    return this.start.from + this.received
  }

  async until(predicate: () => boolean, what: string, timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      const left = deadline - Date.now()
      if (left <= 0) {
        throw new Error(`timed out waiting for ${what}; text: ${JSON.stringify(this.text.slice(-300))}, messages: ${JSON.stringify(this.messages)}, closed: ${JSON.stringify(this.closed)}`)
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 250))
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  started(): Promise<void> {
    return this.until(() => this.messages.some((m) => m.t === 'start'), 'start')
  }

  type(input: string): void {
    this.ws.send(new TextEncoder().encode(input))
  }

  control(message: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message))
  }

  close(): void {
    this.ws.close()
  }
}

describe('terminal protocol v2', () => {
  it('lists the resume capability in health', async () => {
    const daemon = startDaemon()
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/kortix/health`, { headers: authHeaders() })
      const body = (await res.json()) as { capabilities: string[] }
      expect(body.capabilities).toContain(TERMINAL_RESUME_CAPABILITY)
    } finally {
      await daemon.stop()
    }
  })

  it('starts a fresh client at offset 0 of a new terminal and streams bytes as binary frames', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'bash', args: ['-c', 'printf "one\\ntwo\\n"; sleep 30'] })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await client.started()
      expect(client.start.reason).toBe('fresh')
      expect(client.start.from).toBe(0)
      expect(client.start.id).toBe(pty.id)
      expect(client.start.epoch.length).toBeGreaterThan(8)
      await client.until(() => client.text.includes('two'), 'the output')
      expect(client.legacyText).toEqual([])
      client.close()
    } finally {
      await daemon.stop()
    }
  })

  it('carries bytes unchanged, including bytes that are not UTF-8', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, {
        command: 'bash',
        args: ['-c', 'stty raw; printf "\\360\\237\\230\\200|\\377\\376|done"; sleep 30'],
      })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await client.until(() => client.text.includes('done'), 'the output')
      const hex = Buffer.from(client.bytes).toString('hex')
      expect(hex).toContain('f09f9880' + '7c' + 'fffe' + '7c')
      client.close()
    } finally {
      await daemon.stop()
    }
  })

  it('resumes at the exact byte: nothing twice, nothing lost', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, {
        command: 'bash',
        args: ['-c', 'stty -echo; while read line; do for i in 1 2 3 4 5; do echo "$line-$i"; done; done'],
      })
      const first = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await first.started()
      first.type('a\n')
      await first.until(() => first.text.includes('a-5'), 'the first batch')
      const offset = first.next
      const epoch = first.start.epoch
      const seen = first.text
      first.close()
      await first.until(() => first.closed !== null, 'the close')

      // Output the client is not there to see.
      const other = new Client(daemon.port, pty.id, { client: 'w2.1' })
      await other.started()
      other.type('b\n')
      await other.until(() => other.text.includes('b-5'), 'the second batch')

      const second = new Client(daemon.port, pty.id, { client: 'w1.2', from: offset, epoch })
      await second.started()
      expect(second.start.reason).toBe('resume')
      expect(second.start.from).toBe(offset)
      await second.until(() => second.text.includes('b-5'), 'the missed batch')
      const whole = seen + second.text
      for (const line of ['a-1', 'a-5', 'b-1', 'b-2', 'b-3', 'b-4', 'b-5']) {
        expect(whole.split(line).length - 1).toBe(1)
      }
      other.close()
      second.close()
    } finally {
      await daemon.stop()
    }
  })

  it('tells a client whose shell is gone that this is a new one', async () => {
    const daemon = startDaemon()
    try {
      const client = new Client(daemon.port, 'kpty_forgotten', { client: 'w1.3', from: 4096, epoch: 'an-older-epoch' })
      await client.started()
      expect(client.start.reason).toBe('new')
      expect(client.start.id).toBe('kpty_forgotten')
      expect(client.start.epoch).not.toBe('an-older-epoch')
      expect(client.start.from).toBe(0)
      client.close()
    } finally {
      await daemon.stop()
    }
  })

  it('starts a client that is older than the ring from a fresh position', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, {
        command: 'bash',
        args: ['-c', `stty -echo; read go; head -c ${TERMINAL_RING_BYTES + 512 * 1024} /dev/zero | tr '\\0' 'x'; echo; echo end-marker; sleep 30`],
      })
      const first = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await first.started()
      const epoch = first.start.epoch
      first.close()
      await first.until(() => first.closed !== null, 'the close')

      // A client that acknowledges everything drains the output through the ring.
      const drain = new Client(daemon.port, pty.id, { client: 'w2.1' })
      await drain.started()
      drain.ws.addEventListener('message', () => drain.control({ t: 'ack', offset: drain.next }))
      drain.type('go\n')
      await drain.until(() => drain.text.includes('end-marker'), 'the flood', 20_000)

      const late = new Client(daemon.port, pty.id, { client: 'w1.2', from: 0, epoch })
      await late.started()
      expect(late.start.reason).toBe('gap')
      expect(late.start.from).toBeGreaterThan(0)
      expect(late.start.total).toBeGreaterThan(TERMINAL_RING_BYTES)
      await late.until(() => late.text.includes('end-marker'), 'the tail')
      drain.close()
      late.close()
    } finally {
      await daemon.stop()
    }
  }, 30_000)

  it('never sends more than the window past the last acknowledgement', async () => {
    const daemon = startDaemon()
    try {
      const size = 3 * 1024 * 1024
      const pty = await createPty(daemon.port, {
        command: 'bash',
        args: ['-c', `stty -echo; read go; head -c ${size} /dev/zero | tr '\\0' 'x'; echo; echo end-marker; sleep 30`],
      })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await client.started()
      client.type('go\n')
      await client.until(() => client.received >= TERMINAL_WINDOW_BYTES, 'a full window')
      // The stream stops at the window until the client acknowledges.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(client.received).toBeLessThanOrEqual(TERMINAL_WINDOW_BYTES)
      expect(client.text.includes('end-marker')).toBe(false)

      client.ws.addEventListener('message', () => client.control({ t: 'ack', offset: client.next }))
      client.control({ t: 'ack', offset: client.next })
      await client.until(() => client.text.includes('end-marker'), 'the rest', 20_000)
      expect(client.received).toBeGreaterThan(size)
      client.close()
    } finally {
      await daemon.stop()
    }
  }, 30_000)

  it('gives a window one connection: the newer one supersedes the older', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'bash', args: ['-c', 'stty -echo; cat'] })
      const older = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await older.started()
      const newer = new Client(daemon.port, pty.id, { client: 'w1.2' })
      await newer.started()
      await older.until(() => older.closed !== null, 'the older connection to close')
      expect(older.closed?.code).toBe(TERMINAL_CLOSE_SUPERSEDED)

      // A connection that arrives late with a lower number is refused.
      const stale = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await stale.until(() => stale.closed !== null, 'the stale connection to close')
      expect(stale.closed?.code).toBe(TERMINAL_CLOSE_SUPERSEDED)

      newer.type('still here\n')
      await newer.until(() => newer.text.includes('still here'), 'the echo')
      newer.close()
    } finally {
      await daemon.stop()
    }
  })

  it('reports the exit code in an exit message, after the last output', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'bash', args: ['-c', 'stty -echo; read go; echo last-words; exit 7'] })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await client.started()
      client.type('go\n')
      await client.until(() => client.closed !== null, 'the close')
      expect(client.text).toContain('last-words')
      expect(client.messages.at(-1)).toEqual({ t: 'exit', code: 7, signal: null })
      expect(client.closed).toEqual({ code: 1000, reason: 'pty exited (7)' })

      // A client that connects after the exit still gets the output, then the same code.
      const late = new Client(daemon.port, pty.id, { client: 'w2.1' })
      await late.until(() => late.closed !== null, 'the close')
      expect(late.start.reason).toBe('fresh')
      expect(late.text).toContain('last-words')
      expect(late.messages.at(-1)).toEqual({ t: 'exit', code: 7, signal: null })
      expect(late.closed).toEqual({ code: 1000, reason: 'pty exited (7)' })
    } finally {
      await daemon.stop()
    }
  })

  it('restarts an interactive shell in place when it exits: same id, same stream, a new shell', async () => {
    const saved = process.env.SHELL
    process.env.SHELL = '/bin/bash'
    const daemon = startDaemon()
    try {
      const client = new Client(daemon.port, null, { client: 'w1.1' })
      await client.started()
      client.type('echo ready-$((1+1))\n')
      await client.until(() => client.text.includes('ready-2'), 'the first shell')
      const id = client.start.id
      const list = async () =>
        (await (await fetch(`http://127.0.0.1:${daemon.port}/kortix/pty`, { headers: authHeaders() })).json()) as Array<{ id: string; status: string; pid: number }>
      const before = (await list()).find((row) => row.id === id)!
      client.type('exit 3\n')
      await client.until(() => client.messages.some((m) => m.t === 'restart'), 'the restart message')
      expect(client.messages.find((m) => m.t === 'restart')).toEqual({ t: 'restart', code: 3, signal: null })
      await client.until(() => client.text.includes('Shell exited (3)'), 'the restart line')
      client.type('echo again-$((40+2))\n')
      await client.until(() => client.text.includes('again-42'), 'output of the new shell')
      expect(client.closed).toBeNull()
      expect(client.messages.some((m) => m.t === 'exit')).toBe(false)
      const after = (await list()).find((row) => row.id === id)!
      expect(after.status).toBe('running')
      expect(after.pid).not.toBe(before.pid)

      // Removing the terminal ends it for good: no shell comes back.
      await fetch(`http://127.0.0.1:${daemon.port}/kortix/pty/${id}`, { method: 'DELETE', headers: authHeaders() })
      await Bun.sleep(300)
      expect((await list()).some((row) => row.id === id)).toBe(false)
      client.close()
    } finally {
      await daemon.stop()
      if (saved === undefined) delete process.env.SHELL
      else process.env.SHELL = saved
    }
  })

  it('stops restarting a shell that dies at once, and reports the exit', async () => {
    const saved = process.env.SHELL
    process.env.SHELL = '/bin/false'
    const daemon = startDaemon()
    try {
      const client = new Client(daemon.port, null, { client: 'w1.1' })
      await client.until(() => client.closed !== null, 'the close')
      expect(client.messages.filter((m) => m.t === 'restart').length).toBe(2)
      expect(client.messages.at(-1)).toEqual({ t: 'exit', code: 1, signal: null })
    } finally {
      await daemon.stop()
      if (saved === undefined) delete process.env.SHELL
      else process.env.SHELL = saved
    }
  })

  it('gives a command that ended before its client connected its whole output from byte 0', async () => {
    const daemon = startDaemon()
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/kortix/pty`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ command: 'bash', args: ['-c', 'echo fast-output; exit 4'] }),
      })
      const pty = (await res.json()) as { id: string; epoch: string }
      expect(pty.epoch.length).toBeGreaterThan(8)
      // Let the command end with nobody attached.
      const listed = async (): Promise<string> => {
        const list = (await (await fetch(`http://127.0.0.1:${daemon.port}/kortix/pty`, { headers: authHeaders() })).json()) as Array<{ id: string; status: string }>
        return list.find((row) => row.id === pty.id)?.status ?? 'gone'
      }
      for (let i = 0; i < 100 && (await listed()) !== 'exited'; i++) await new Promise((resolve) => setTimeout(resolve, 20))
      expect(await listed()).toBe('exited')

      const client = new Client(daemon.port, pty.id, { client: 'w1.1', from: 0, epoch: pty.epoch })
      await client.until(() => client.closed !== null, 'the close')
      expect(client.start.reason).toBe('resume')
      expect(client.start.from).toBe(0)
      expect(client.text).toBe('fast-output\r\n')
      expect(client.messages.at(-1)).toEqual({ t: 'exit', code: 4, signal: null })
    } finally {
      await daemon.stop()
    }
  })

  it('starts a terminal with echo off when asked: piped input is not printed back', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'cat', echo: false })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await client.started()
      // Sent at once: no program had time to change the terminal settings itself.
      client.type('a\nb\n')
      await client.until(() => client.text.includes('b'), 'the output')
      client.type('\x04')
      await client.until(() => client.closed !== null, 'the close')
      expect(client.text).toBe('a\r\nb\r\n')
    } finally {
      await daemon.stop()
    }
  })

  it('resizes from the connect size and from a resize message, and answers a ping', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'bash', args: ['-c', 'stty -echo; while read line; do stty size; done'] })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1', cols: 132, rows: 43 })
      await client.started()
      expect(client.start.cols).toBe(132)
      expect(client.start.rows).toBe(43)
      client.type('\n')
      await client.until(() => client.text.includes('43 132'), 'the connect size')
      client.control({ t: 'resize', cols: 90, rows: 30 })
      client.control({ t: 'ping', n: 5 })
      await client.until(() => client.messages.some((m) => m.t === 'pong' && m.n === 5), 'the pong')
      client.type('\n')
      await client.until(() => client.text.includes('30 90'), 'the new size')
      client.close()
    } finally {
      await daemon.stop()
    }
  })

  it('never types a control message into the shell', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'bash', args: ['-c', 'stty -echo; cat'] })
      const client = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await client.started()
      client.control({ t: 'ack', offset: 0 })
      client.control({ t: 'ping', n: 1 })
      client.ws.send('{"t":"unknown"}')
      client.type('typed\n')
      await client.until(() => client.text.includes('typed'), 'the echo')
      expect(client.text).not.toContain('"t"')
      client.close()
    } finally {
      await daemon.stop()
    }
  })

  it('starts a fresh client on the alternate screen at the newest byte, with the modes that are on', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, {
        command: 'bash',
        // The program waits for the first client: printed before it connects,
        // the alternate screen would already be on and a fresh start shows nothing.
        args: ['-c', 'stty -echo; read go; printf "history\\n\\033[?1049h\\033[?1000h\\033[?1006hfull-screen"; sleep 30'],
      })
      const first = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await first.started()
      first.type('go\n')
      await first.until(() => first.text.includes('full-screen'), 'the program')
      const second = new Client(daemon.port, pty.id, { client: 'w2.1' })
      await second.started()
      expect(second.start.reason).toBe('fresh')
      expect(second.start.from).toBe(second.start.total)
      expect(second.start.modes.altScreen).toBe(1049)
      expect(second.start.modes.mouse).toEqual([1000])
      expect(second.start.modes.mouseEncoding).toEqual([1006])
      first.close()
      second.close()
    } finally {
      await daemon.stop()
    }
  })

  it('reports the modes at the resume offset, not the newest ones', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, {
        command: 'bash',
        args: ['-c', 'stty -echo; printf "before"; read go; printf "\\033[?2004hafter"; sleep 30'],
      })
      const first = new Client(daemon.port, pty.id, { client: 'w1.1' })
      await first.until(() => first.text.includes('before'), 'the first output')
      const offset = first.next
      first.type('go\n')
      await first.until(() => first.text.includes('after'), 'the second output')
      const resumed = new Client(daemon.port, pty.id, { client: 'w2.1', from: offset, epoch: first.start.epoch })
      await resumed.started()
      expect(resumed.start.reason).toBe('resume')
      expect(resumed.start.modes.bracketedPaste).toBe(false)
      await resumed.until(() => resumed.text.includes('after'), 'the replay')
      expect(resumed.text).toContain('\x1b[?2004h')
      first.close()
      resumed.close()
    } finally {
      await daemon.stop()
    }
  })

  it('keeps the previous protocol for a client that does not ask for v2', async () => {
    const daemon = startDaemon()
    try {
      const pty = await createPty(daemon.port, { command: 'bash', args: ['-c', 'printf "h\\303\\251llo\\n"; sleep 30'] })
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/kortix/pty/${pty.id}/connect`, {
        headers: { [KORTIX_USER_CONTEXT_HEADER]: signCtx() },
      } as unknown as string[])
      const frames: unknown[] = []
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out; frames: ${JSON.stringify(frames)}`)), 5_000)
        ws.onmessage = (event) => {
          frames.push(event.data)
          if (frames.join('').includes('héllo')) {
            clearTimeout(timer)
            resolve()
          }
        }
      })
      expect(frames.every((frame) => typeof frame === 'string')).toBe(true)
      ws.close()
    } finally {
      await daemon.stop()
    }
  })

  it('refuses invalid v2 connect parameters', async () => {
    const daemon = startDaemon()
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/kortix/pty/connect?v=2&client=bad&cols=80&rows=24`, {
        headers: { [KORTIX_USER_CONTEXT_HEADER]: signCtx(), upgrade: 'websocket', connection: 'Upgrade' },
      })
      expect(res.status).toBe(400)
    } finally {
      await daemon.stop()
    }
  })
})
