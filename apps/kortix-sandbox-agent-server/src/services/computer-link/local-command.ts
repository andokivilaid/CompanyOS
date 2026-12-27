/**
 * `kortixd local …`: from a shell in the sandbox, reach the computer of the
 * person this session belongs to. One request per run over the daemon's
 * socket (`local-socket.ts`).
 *
 * Exit codes: 0 success, 69 no computer linked or none available (one line
 * on stderr names the reason and its fix; the shims then fall back to the
 * sandbox's own tool), 1 any other error.
 *
 * The tool modes (`xclip`, `wl-paste`, `wl-copy`, `pbcopy`, `pbpaste`,
 * `xdg-open`, `open`, `notify-send`) behave like the real tools as coding
 * agents call them. Claude Code reads a pasted image with
 *   xclip -selection clipboard -t TARGETS -o
 *   xclip -selection clipboard -t image/png -o > <file>
 * and `wl-paste -l` / `wl-paste --type image/png` when xclip fails.
 */
import { readFileSync } from 'node:fs'
import { callLocalSocket, localSocketPath, LocalSocketUnreachable, type LocalNeed } from './local-socket'
import { LOCAL_UNAVAILABLE_EXIT } from './shims'
import type { ComputerLinkStatus } from '@kortix/api-contract/computer-link'

const CALL_TIMEOUT_MS = 60_000

export interface LocalIo {
  readStdin(): Promise<Uint8Array>
  stdout(bytes: Uint8Array | string): Promise<void>
  stderr(text: string): Promise<void>
}

/** An outcome that ends the command: what to print and the exit code. */
class Exit extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

const fail = (message: string) => new Exit(1, message)

async function call(op: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  let reply
  try {
    reply = await callLocalSocket(localSocketPath(), op, args, CALL_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof LocalSocketUnreachable) throw new Exit(LOCAL_UNAVAILABLE_EXIT, `No computer: ${err.message}.`)
    throw fail((err as Error).message)
  }
  if (reply.ok) return reply.result
  throw new Exit(reply.error.code === 'unavailable' ? LOCAL_UNAVAILABLE_EXIT : 1, reply.error.message)
}

/** Fails with 69 before stdin is read, so a shim that falls back still has it. */
async function need(what: LocalNeed): Promise<void> {
  await call('ready', { need: what })
}

const decoder = new TextDecoder()

async function copyIn(io: LocalIo, files: string[] = []): Promise<void> {
  await need('clipboard')
  let text: string
  if (files.length === 0) {
    text = decoder.decode(await io.readStdin())
  } else {
    text = ''
    for (const file of files) {
      try {
        text += readFileSync(file, 'utf8')
      } catch (err) {
        throw fail(`${file}: ${(err as Error).message}`)
      }
    }
  }
  await call('copy', { text })
}

/** A MIME type or X target that names text. */
export function isTextTarget(target: string): boolean {
  const t = target.toLowerCase()
  return t.startsWith('text/') || ['utf8_string', 'string', 'text', 'compound_text'].includes(t)
}

/** Unavailability ends the command with 69; any other failure gives `fallback`. */
async function orElse<T>(run: () => Promise<T>, fallback: (err: Exit) => T): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof Exit && err.code !== LOCAL_UNAVAILABLE_EXIT) return fallback(err)
    throw err
  }
}

async function targets(): Promise<string[]> {
  return orElse(async () => (await call('targets')).targets as string[], () => [])
}

async function image(): Promise<Uint8Array | null> {
  return orElse(async () => new Uint8Array(Buffer.from(String((await call('image')).b64 ?? ''), 'base64')), () => null)
}

async function paste(): Promise<string> {
  return String((await call('paste')).text ?? '')
}

// ── xclip ───────────────────────────────────────────────────────────────────

export interface XclipArgs {
  out: boolean
  target: string | null
  selection: 'clipboard' | 'primary' | 'secondary'
  files: string[]
  rmlastnl: boolean
  version: boolean
  help: boolean
}

/** xclip's options: one dash (two are accepted), any unambiguous prefix (`-sel c`, `-o`, `-t`). */
export function parseXclip(args: string[]): XclipArgs {
  const x: XclipArgs = { out: false, target: null, selection: 'clipboard', files: [], rmlastnl: false, version: false, help: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const name = arg.startsWith('-') ? arg.replace(/^-+/, '') : ''
    if (!name) {
      x.files.push(arg)
      continue
    }
    const is = (full: string, min: number) => name.length >= min && full.startsWith(name)
    const value = () => {
      const v = args[++i]
      if (v === undefined) throw fail(`xclip: option -${name} needs a value`)
      return v
    }
    if (is('out', 1)) x.out = true
    else if (is('in', 1)) x.out = false
    else if (is('target', 1)) x.target = value()
    else if (is('selection', 2) || name === 's') {
      const v = value()
      const first = v[0]
      if (first === 'p') x.selection = 'primary'
      else if (first === 's') x.selection = 'secondary'
      else if (first === 'c') x.selection = 'clipboard'
      else throw fail(`xclip: unknown selection ${v}`)
    } else if (is('display', 1) || is('loops', 1)) value()
    else if (is('rmlastnl', 1)) x.rmlastnl = true
    else if (is('version', 1)) x.version = true
    else if (is('help', 1)) x.help = true
    else if (is('silent', 3) || is('quiet', 1) || is('verbose', 1) || is('noutf8', 1) || is('filter', 1) || is('sensitive', 3)) {
      // Accepted and ignored.
    } else throw fail(`xclip: unknown option -${name}`)
  }
  return x
}

async function xclip(args: string[], io: LocalIo): Promise<void> {
  const x = parseXclip(args)
  if (x.help || x.version) return io.stdout('xclip (Kortix): the clipboard of the computer this session is linked to\n')
  if (!x.out) {
    if (x.target && !isTextTarget(x.target)) throw fail("xclip: only text goes to your computer's clipboard from the sandbox")
    return copyIn(io, x.files)
  }
  const target = x.target
  if (target === 'TARGETS') {
    await need('clipboard')
    return io.stdout(`TARGETS\n${(await targets()).map((t) => `${t}\n`).join('')}`)
  }
  if (target && target.toLowerCase() === 'image/png') {
    const png = await image()
    if (!png) throw fail('Error: target image/png not available')
    return io.stdout(png)
  }
  if (target && !isTextTarget(target)) {
    await need('clipboard')
    throw fail(`Error: target ${target} not available`)
  }
  let text = await orElse(paste, (err) => {
    throw fail(`Error: target STRING not available (${err.message})`)
  })
  if (x.rmlastnl && text.endsWith('\n')) text = text.slice(0, -1)
  return io.stdout(text)
}

// ── wl-paste / wl-copy ──────────────────────────────────────────────────────

export interface WlPasteArgs {
  list: boolean
  type: string | null
  noNewline: boolean
  watch: boolean
  help: boolean
  version: boolean
}

export function parseWlPaste(args: string[]): WlPasteArgs {
  const w: WlPasteArgs = { list: false, type: null, noNewline: false, watch: false, help: false, version: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? null : arg.slice(eq + 1)
    switch (flag) {
      case '-l':
      case '--list-types':
        w.list = true
        break
      case '-n':
      case '--no-newline':
        w.noNewline = true
        break
      case '-p':
      case '--primary':
        break
      case '-w':
      case '--watch':
        // The rest is the command to run on each change.
        w.watch = true
        i = args.length
        break
      case '-h':
      case '--help':
        w.help = true
        break
      case '-v':
      case '--version':
        w.version = true
        break
      case '-t':
      case '--type': {
        const v = inline ?? args[++i]
        if (v === undefined) throw fail('wl-paste: --type needs a value')
        w.type = v
        break
      }
      case '-s':
      case '--seat':
        if (inline === null) i++
        break
      default:
        throw fail(`wl-paste: unknown option ${arg}`)
    }
  }
  return w
}

async function wlPaste(args: string[], io: LocalIo): Promise<void> {
  const w = parseWlPaste(args)
  if (w.help || w.version) return io.stdout('wl-paste (Kortix): the clipboard of the computer this session is linked to\n')
  if (w.watch) throw fail('wl-paste: --watch is not supported in a Kortix sandbox')
  if (w.list) {
    await need('clipboard')
    const list = await targets()
    if (list.length === 0) throw fail('Nothing is copied')
    return io.stdout(list.map((t) => `${t}\n`).join(''))
  }
  const type = w.type
  if (type && type.toLowerCase().startsWith('image/')) {
    if (type.toLowerCase() !== 'image/png') {
      await need('clipboard')
      throw fail('No suitable type of content copied')
    }
    const png = await image()
    if (!png) throw fail('No suitable type of content copied')
    return io.stdout(png)
  }
  if (type && !isTextTarget(type)) {
    await need('clipboard')
    throw fail('No suitable type of content copied')
  }
  let text = await orElse(paste, (err) => {
    throw fail(`Nothing is copied (${err.message})`)
  })
  if (!w.noNewline && !text.endsWith('\n')) text += '\n'
  return io.stdout(text)
}

async function wlCopy(args: string[], io: LocalIo): Promise<void> {
  const words: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (['-t', '--type', '-s', '--seat'].includes(arg)) i++
    else if (arg === '-c' || arg === '--clear') return
    else if (['-o', '--paste-once', '-f', '--foreground', '-n', '--trim-newline', '-p', '--primary', '-r', '--regular'].includes(arg)) continue
    else if (['-h', '--help', '-v', '--version'].includes(arg)) return io.stdout('wl-copy (Kortix): text to the computer this session is linked to\n')
    else if (arg.startsWith('--type=') || arg.startsWith('--seat=')) continue
    else words.push(arg)
  }
  if (words.length === 0) return copyIn(io)
  await call('copy', { text: words.join(' ') })
}

// ── notify-send ─────────────────────────────────────────────────────────────

const NOTIFY_VALUED = ['-u', '--urgency', '-t', '--expire-time', '-a', '--app-name', '-i', '--icon', '-c', '--category', '-h', '--hint', '-r', '--replace-id', '-A', '--action']

/** libnotify's `notify-send [options] SUMMARY [BODY]`: options are accepted and ignored. */
export function parseNotifySend(args: string[]): { summary: string; body: string } | { exit: number; text: string } {
  const words: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (['-?', '--help', '-v', '--version'].includes(arg)) return { exit: 0, text: 'notify-send (Kortix): a notification on the computer this session is linked to\n' }
    if (NOTIFY_VALUED.includes(arg)) i++
    else if (arg === '--') {
      words.push(...args.slice(i + 1))
      break
    } else if (arg.startsWith('-') && arg.length > 1) continue
    else words.push(arg)
  }
  if (words.length === 0) return { exit: 1, text: 'notify-send: no summary\n' }
  return { summary: words[0]!, body: words.slice(1).join(' ') }
}

// ── status ──────────────────────────────────────────────────────────────────

function statusText(status: ComputerLinkStatus, reason: { reason: string; message: string } | null): string {
  const lines: string[] = []
  const c = status.computer
  if (status.linked && c) {
    lines.push(`Computer: linked to ${c.name} (${c.os}, user ${c.user})${status.since ? ` since ${status.since}` : ''}`)
    const allows = [
      `files (${status.allows.write ? 'read and write' : 'read only'})`,
      ...(['clipboard', 'open', 'notify'] as const).filter((k) => status.allows[k]),
    ]
    lines.push(`Allows: ${allows.join(', ')}`)
  } else {
    lines.push(`Computer: not linked${c ? ` (last: ${c.name})` : ''}`)
    if (reason) lines.push(`Why: ${reason.reason}: ${reason.message}`)
  }
  lines.push(`Mount: /computer ${status.mount.state}${status.mount.detail ? `: ${status.mount.detail}` : ''}`)
  if (status.mapped.length > 0) lines.push(`Mapped: ${status.mapped.join(', ')}`)
  for (const p of status.ports ?? []) lines.push(`Port: ${p.port}${p.name ? ` (${p.name})` : ''} is localhost:${p.local} on your computer`)
  return `${lines.join('\n')}\n`
}

// ── dispatch ────────────────────────────────────────────────────────────────

const USAGE = `usage: kortixd local <command>
  status [--json]                 the computer this session is linked to
  ports [--json]                  this sandbox's ports on your computer, and the reverse ports
  port <n> [--stop]               your computer's localhost:<n> in this sandbox
  open <url>                      open a link in your browser
  copy                            stdin to your clipboard
  paste                           your clipboard (text) to stdout
  notify <message> [--title T]    a notification on your computer
  xclip|wl-paste|wl-copy|pbcopy|pbpaste|xdg-open|open|notify-send -- <args>
                                  the tool, answered by your computer
exit 69: no computer is linked or available (stderr says why and how to fix it)
`

function flagValue(args: string[], name: string): { value: string | null; rest: string[] } {
  const rest: string[] = []
  let value: string | null = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === name) value = args[++i] ?? ''
    else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1)
    else rest.push(arg)
  }
  return { value, rest }
}

async function run(sub: string | undefined, args: string[], io: LocalIo): Promise<void> {
  switch (sub) {
    case 'status': {
      const { status, reason } = (await call('status', { link: true })) as {
        status: ComputerLinkStatus
        reason: { reason: string; message: string } | null
      }
      return io.stdout(args.includes('--json') ? `${JSON.stringify(status, null, 2)}\n` : statusText(status, reason))
    }
    case 'ports': {
      const result = (await call('ports')) as {
        linked: boolean
        sandbox: Array<{ port: number; name?: string; cmd?: string; local?: number }>
        reverse: Array<{ port: number; bound: number }>
      }
      if (args.includes('--json')) return io.stdout(`${JSON.stringify({ sandbox: result.sandbox, reverse: result.reverse }, null, 2)}\n`)
      const lines: string[] = []
      if (result.sandbox.length === 0) lines.push('No sandbox port is offered to your computer.')
      for (const p of result.sandbox) {
        const where = p.local !== undefined ? `localhost:${p.local} on your computer` : result.linked ? 'waiting for your computer' : 'not linked'
        lines.push(`${p.port}${p.name ? ` ${p.name}` : ''} -> ${where}`)
      }
      for (const r of result.reverse) lines.push(`localhost:${r.bound} in this sandbox -> localhost:${r.port} on your computer`)
      return io.stdout(`${lines.join('\n')}\n`)
    }
    case 'port': {
      const port = args.find((a) => /^\d+$/.test(a))
      if (!port) throw fail('usage: kortixd local port <n> [--stop]')
      if (args.includes('--stop')) {
        const { stopped } = (await call('port', { port: Number(port), stop: true })) as { stopped: boolean }
        if (!stopped) throw fail(`port ${port} is not forwarded from your computer`)
        return
      }
      const { bound } = (await call('port', { port: Number(port) })) as { bound: number }
      return io.stdout(`localhost:${bound}\n`)
    }
    case 'open':
    case 'xdg-open': {
      const url = args.find((a) => !a.startsWith('-'))
      if (!url) throw fail(`usage: kortixd local ${sub} <url>`)
      await call('open', { url })
      return
    }
    case 'copy':
    case 'pbcopy':
      return copyIn(io)
    case 'paste':
    case 'pbpaste':
      return io.stdout(await paste())
    case 'notify': {
      const { value: title, rest } = flagValue(args, '--title')
      if (rest.length === 0) throw fail('usage: kortixd local notify <message> [--title T]')
      await call('notify', { title: title ?? 'Kortix', body: rest.join(' ') })
      return
    }
    case 'notify-send': {
      const parsed = parseNotifySend(args)
      if ('exit' in parsed) {
        if (parsed.exit === 0) return io.stdout(parsed.text)
        throw fail(parsed.text.trimEnd())
      }
      const { summary, body } = parsed
      await call('notify', body ? { title: summary, body } : { title: 'Kortix', body: summary })
      return
    }
    case 'xclip':
      return xclip(args, io)
    case 'wl-paste':
      return wlPaste(args, io)
    case 'wl-copy':
      return wlCopy(args, io)
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      return io.stdout(USAGE)
    default:
      throw fail(`kortixd local: unknown command ${sub}\n${USAGE}`.trimEnd())
  }
}

/** `kortixd local <sub> [--] <args>`. Returns the exit code. */
export async function runLocalCommand(argv: string[], io: LocalIo): Promise<number> {
  const [sub, ...rest] = argv
  const args = rest[0] === '--' ? rest.slice(1) : rest
  try {
    await run(sub, args, io)
    return 0
  } catch (err) {
    if (err instanceof Exit) {
      if (err.message) await io.stderr(`${err.message}\n`)
      return err.code
    }
    await io.stderr(`kortixd local: ${(err as Error).message}\n`)
    return 1
  }
}

/** The process's own stdin, stdout and stderr. */
export const processIo: LocalIo = {
  // Bun.stdin, not process.stdin: a module the daemon entry loads touches process.stdin, which then reads nothing.
  async readStdin() {
    return new Uint8Array(await Bun.stdin.arrayBuffer())
  },
  // Bun.write resolves once the bytes are out, so the exit that follows cuts nothing off.
  async stdout(bytes) {
    await Bun.write(Bun.stdout, bytes)
  },
  async stderr(text) {
    await Bun.write(Bun.stderr, text)
  },
}
