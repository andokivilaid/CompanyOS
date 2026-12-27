/**
 * The daemon's unix socket for `kortixd local` (and the shims behind it):
 * `<runtime state>/computer-local.sock`, mode 0600.
 *
 * One JSON line per request, `{ op, args }`, one JSON line back:
 * `{ ok: true, result }` or `{ ok: false, error: { code, message } }`.
 * `code` is `unavailable` (no computer, or it does not offer that: the CLI
 * exits 69), `refused` (the computer's settings said no) or `failed`. Binary
 * results (a clipboard image) travel as base64 (`b64`).
 */
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { logger } from '@/lib/log/logger'
import { ComputerFsError } from './computer-fs'
import { unavailableFix } from './requester'
import type { ComputerLinkService } from './service'

/** How long an op waits for a link before it answers `unavailable`. */
export const LOCAL_READY_WAIT_MS = 10_000
/** `status` waits this long for a link, so it reports what an op would get. */
export const LOCAL_STATUS_WAIT_MS = 5_000
const MAX_LINE = 64 * 1024 * 1024

export type LocalErrorCode = 'unavailable' | 'refused' | 'failed'
export type LocalReply = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: LocalErrorCode; message: string } }
export type LocalNeed = 'clipboard' | 'open' | 'notify'

export function localSocketPath(env: Record<string, string | undefined> = process.env): string {
  return join(resolveKortixRuntimeStateDirectory(env), 'computer-local.sock')
}

class LocalError extends Error {
  constructor(
    readonly code: LocalErrorCode,
    message: string,
  ) {
    super(message)
  }
}

const NEED_NAMES: Record<LocalNeed, string> = { clipboard: 'its clipboard', open: 'opening links', notify: 'notifications' }

/** The one line that names why there is no computer, and its fix. */
export function unavailableLine(service: ComputerLinkService): string {
  const reason = service.reason()
  if (!reason) return 'No computer linked yet: the link request is still out. Try again in a moment.'
  const fix = unavailableFix(reason.reason)
  return reason.message === fix ? `No computer (${reason.reason}): ${fix}` : `No computer (${reason.reason}): ${reason.message} ${fix}`
}

async function ensure(service: ComputerLinkService, need: LocalNeed): Promise<void> {
  if (!(await service.link.ready(LOCAL_READY_WAIT_MS))) throw new LocalError('unavailable', unavailableLine(service))
  const hello = service.link.hello()
  if (!hello || !hello[need]) {
    throw new LocalError(
      'unavailable',
      `Your computer${hello ? ` (${hello.hostname})` : ''} does not allow ${NEED_NAMES[need]}: turn on desktop access in the computer agent's settings.`,
    )
  }
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

async function handle(service: ComputerLinkService, op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const link = service.link
  switch (op) {
    case 'status':
      if (args.link === true) await link.ready(LOCAL_STATUS_WAIT_MS)
      return { status: service.status(), reason: service.reason() }
    case 'ready':
      await ensure(service, (args.need as LocalNeed) in NEED_NAMES ? (args.need as LocalNeed) : 'clipboard')
      return {}
    case 'open': {
      const url = text(args.url, 8192)
      if (!/^(https?:\/\/|mailto:)/i.test(url)) throw new LocalError('failed', `Not a link: ${url}. Only http, https and mailto links open on your computer.`)
      await ensure(service, 'open')
      await link.call({ op: 'open', url })
      return {}
    }
    case 'copy':
      await ensure(service, 'clipboard')
      await link.call({ op: 'clipboard.write', text: text(args.text, 16 * 1024 * 1024) })
      return {}
    case 'paste': {
      await ensure(service, 'clipboard')
      const { result } = await link.call({ op: 'clipboard.read', type: 'text' })
      return { text: result.text ?? '' }
    }
    case 'targets': {
      await ensure(service, 'clipboard')
      return { targets: (await link.call({ op: 'clipboard.targets' })).result.targets }
    }
    case 'image': {
      await ensure(service, 'clipboard')
      const { bytes } = await link.call({ op: 'clipboard.read', type: 'image/png' })
      return { b64: Buffer.from(bytes).toString('base64') }
    }
    case 'notify':
      await ensure(service, 'notify')
      await link.call({ op: 'notify', title: text(args.title, 256) || 'Kortix', body: text(args.body, 4096) })
      return {}
    case 'port': {
      const port = Number(args.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new LocalError('failed', `not a port: ${String(args.port)}`)
      if (args.stop === true) return { port, stopped: await service.reverse.remove(port) }
      const bound = await service.reverse.add(port)
      // Ask for the link now, so the first connection finds it up.
      void link.ready(0)
      return { ...bound, linked: link.linked() }
    }
    case 'ports':
      return { linked: link.linked(), sandbox: service.sandboxPorts(), reverse: service.reverse.list() }
    default:
      throw new LocalError('failed', `unknown op: ${op}`)
  }
}

async function answer(service: ComputerLinkService, line: string): Promise<LocalReply> {
  let request: { op?: unknown; args?: unknown }
  try {
    request = JSON.parse(line)
  } catch {
    return { ok: false, error: { code: 'failed', message: 'malformed request' } }
  }
  const args = typeof request.args === 'object' && request.args !== null ? (request.args as Record<string, unknown>) : {}
  try {
    return { ok: true, result: await handle(service, String(request.op), args) }
  } catch (err) {
    if (err instanceof LocalError) return { ok: false, error: { code: err.code, message: err.message } }
    if (err instanceof ComputerFsError) {
      return { ok: false, error: { code: err.refused ? 'refused' : 'failed', message: err.refused ? `Your computer refused: ${err.message}` : err.message } }
    }
    return { ok: false, error: { code: 'failed', message: (err as Error).message } }
  }
}

function serveConnection(service: ComputerLinkService, socket: Socket): void {
  let buffer = ''
  let chain = Promise.resolve()
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    if (buffer.length > MAX_LINE) {
      socket.destroy()
      return
    }
    for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      if (!line.trim()) continue
      chain = chain.then(async () => {
        const reply = await answer(service, line)
        if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`)
      })
    }
  })
  socket.on('error', () => {})
}

/** Serve the socket. Replaces a socket file an earlier daemon left. */
export async function serveLocalSocket(service: ComputerLinkService, path: string = localSocketPath()): Promise<Server> {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  const server = createServer((socket) => serveConnection(service, socket))
  return await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      chmodSync(path, 0o600)
      server.on('error', (err) => logger.warn('[computer-link] local socket error', { err: err.message }))
      resolve(server)
    })
  })
}

/** The daemon does not answer on the socket (not running, or older than `kortixd local`). */
export class LocalSocketUnreachable extends Error {}

/** One request over the socket. */
export function callLocalSocket(path: string, op: string, args: Record<string, unknown>, timeoutMs: number): Promise<LocalReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    let buffer = ''
    let connected = false
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`the Kortix daemon did not answer in ${Math.round(timeoutMs / 1000)} s`))
    }, timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      connected = true
      socket.write(`${JSON.stringify({ op, args })}\n`)
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const at = buffer.indexOf('\n')
      if (at === -1) return
      clearTimeout(timer)
      socket.end()
      try {
        resolve(JSON.parse(buffer.slice(0, at)) as LocalReply)
      } catch {
        reject(new Error('the Kortix daemon answered nonsense'))
      }
    })
    socket.on('error', (err) => {
      clearTimeout(timer)
      if (!connected) reject(new LocalSocketUnreachable(`the Kortix daemon is not answering on ${path} (${(err as NodeJS.ErrnoException).code ?? err.message})`))
      else reject(err)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      if (!buffer.includes('\n')) reject(new Error('the Kortix daemon hung up'))
    })
  })
}
