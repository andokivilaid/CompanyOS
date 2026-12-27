import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'

import {
  TERMINAL_CLOSE_SUPERSEDED,
  TERMINAL_FRESH_REPLAY_BYTES,
  TERMINAL_RING_BYTES,
  TERMINAL_WINDOW_BYTES,
  TerminalModeTracker,
  parseTerminalClientMessage,
  splitTerminalClientId,
  type TerminalConnectParams,
  type TerminalModes,
  type TerminalServerMessage,
  type TerminalStartReason,
} from '@kortix/api-contract/terminal'

import type { Config } from '@/lib/config/config'
import {
  KORTIX_USER_CONTEXT_HEADER,
  verifyKortixUserContext,
} from '@/lib/kortix-api/kortix-user-context'
import { logger } from '@/lib/log/logger'
import { personTerminalEnv } from '@/services/computer-link/terminal-env'

import { ByteRing } from './pty-ring'

/**
 * DEF-D 2026-09-26 — how long a running pty with no attached viewer may sit
 * silent before it stops counting as "live work" the agent swap must protect.
 *
 * A Platinum box is suspended and resumed rather than rebooted, so this
 * daemon process can run for weeks (measured: 30.8 days). Over that lifetime
 * a terminal someone opened once and then navigated away from — never typed
 * `exit`, just closed the tab — sits `status: 'running'` forever, and
 * treating that as live work blocked EVERY later swap on the box: the pty
 * blocker fired on every single reconcile, for hours, and the box never
 * gained a daemon update again.
 *
 * 30 minutes is generous against a real interactive session (nobody
 * genuinely watching a shell goes half an hour without a keystroke or a
 * scrollback glance — and glancing at it is an attach, which resets the
 * clock to zero regardless of this bound) and small against "the box lives
 * for weeks" — so a fleet that used to wait forever now waits at most this
 * long per abandoned terminal. A pty that keeps producing output (a tailed
 * log, a running build) is never silent long enough to reach it: every
 * broadcast resets `lastActivityAt`, so it stays protected for as long as it
 * is genuinely doing something. Visible on `GET /kortix/pty` as `idleMs`
 * against this bound, and in the swap-deferred log line's `detail`.
 */
export const PTY_ABANDONED_AFTER_MS = 30 * 60_000

/**
 * Is this pty NOT live work the swap must protect?
 *
 * An exited pty is definitely not — there is nothing left to protect. Among
 * running ones, an attached viewer always wins, regardless of the clock:
 * somebody is looking at it right now. Absent one, a pty younger than the
 * bound is given the benefit of the doubt — a terminal opened 10 s ago with
 * nobody attached yet is a race with the client's own WS handshake, not an
 * abandoned shell.
 */
export function ptyIsAbandoned(
  entry: Pick<KortixPtyMeta, 'status' | 'attachedViewers' | 'idleMs'>,
  thresholdMs: number = PTY_ABANDONED_AFTER_MS,
): boolean {
  if (entry.status !== 'running') return true
  if (entry.attachedViewers > 0) return false
  return entry.idleMs >= thresholdMs
}

/** What `registerAgentSwapBlocker('pty', ...)` actually asks: is ANY pty live work? */
export function ptyHasLiveWork(
  entries: readonly KortixPtyMeta[],
  thresholdMs: number = PTY_ABANDONED_AFTER_MS,
): boolean {
  return entries.some((e) => !ptyIsAbandoned(e, thresholdMs))
}

// The runtime wire's `Pty` shape (id/title/command/args/cwd/status/pid/
// exitCode), the one web/CLI clients read.
//
// `attachedViewers` and `idleMs` are additive to that contract — DEF-D
// 2026-09-26 — so the swap blocker (and anyone inspecting `GET /kortix/pty`)
// can see the same bound the daemon decides a swap by, instead of a bare
// `status: 'running'` that never expires on its own.
export interface KortixPtyMeta {
  id: string
  title: string
  command: string
  args: string[]
  cwd: string
  status: 'running' | 'exited'
  pid: number
  exitCode?: number
  /**
   * This shell's incarnation, minted when it is spawned. A client that resumes
   * with another epoch was reading a shell that is gone.
   */
  epoch: string
  /** Live WS viewers attached right now (see `PtyRegistry.attach`). */
  attachedViewers: number
  /** Milliseconds since the last input, output, or attach on this pty. */
  idleMs: number
}

interface Viewer {
  onData: (chunk: string) => void
  onExit: (exitCode: number | null) => void
}

/** One protocol-v2 socket, as the registry sees it. */
export interface TerminalConnection {
  sendBytes: (bytes: Uint8Array) => void
  sendMessage: (message: TerminalServerMessage) => void
  close: (code: number, reason: string) => void
}

/** What the WS bridge holds for one attached protocol-v2 socket. */
export interface TerminalAttachHandle {
  /** Input bytes for the PTY. A superseded connection's input is dropped. */
  write: (data: string | Uint8Array) => void
  /** A control message (a WebSocket text frame). */
  message: (text: string) => void
  detach: () => void
}

interface TerminalClient {
  window: string
  n: number
  conn: TerminalConnection
  /** Offset of the next byte to send. */
  cursor: number
  /** Offset the client has acknowledged. The daemon never sends past `acked + TERMINAL_WINDOW_BYTES`. */
  acked: number
  closed: boolean
}

interface PtyEntry {
  meta: Omit<KortixPtyMeta, 'attachedViewers' | 'idleMs'>
  proc: ReturnType<typeof Bun.spawn>
  ring: ByteRing
  /** Modes at `ring.total`. */
  modes: TerminalModeTracker
  /** Modes at `ring.base`: every dropped chunk is observed here. */
  baseModes: TerminalModeTracker
  /** Decodes the byte stream for previous-protocol viewers; holds a character split across two reads. */
  decoder: TextDecoder
  cols: number
  rows: number
  viewers: Set<Viewer>
  clients: Set<TerminalClient>
  /** Last input, output, or attach. DEF-D's idle clock. */
  lastActivityAt: number
  exitedAt?: number
  /** The signal that ended the shell, when one did. */
  exitSignal?: string
  /** What the shell is spawned from, again on every restart. */
  spawn: { command: string; args: string[]; cwd: string; env: Record<string, string>; echo: boolean }
  /** An interactive shell (no command given): `exit` starts a new one in place. */
  restartable: boolean
  /** When the current shell was spawned. */
  spawnedAt: number
  /** Shells in a row that died within `QUICK_DEATH_MS`. */
  quickDeaths: number
  /** Removed on purpose: its shell never comes back. */
  removed?: boolean
}

export interface PtySpawnOptions {
  command?: string
  args?: string[]
  cwd?: string
  title?: string
  env?: Record<string, string>
  /**
   * `false` starts the terminal with input echo off. For a command that reads
   * piped input: the terminal must not print that input back into the output.
   */
  echo?: boolean
}

export interface PtyAttachHandle {
  /** Buffered recent output to flush to the viewer immediately on attach. */
  replay: string
  write: (data: string | Uint8Array) => void
  resize: (cols: number, rows: number) => void
  detach: () => void
}

export interface PtyRegistry {
  list(): KortixPtyMeta[]
  create(opts: PtySpawnOptions): KortixPtyMeta
  update(id: string, opts: { title?: string; size?: { rows: number; cols: number } }): KortixPtyMeta | null
  remove(id: string): boolean
  /** Attach a live viewer to a running pty — used by the WS bridge in proxy.ts. */
  attach(id: string, viewer: Viewer): PtyAttachHandle | null
  /**
   * Lookup-or-create: the WS bridge's single entry point for "open a
   * terminal". A requested id that names a *running* entry reattaches (a
   * genuine reconnect resumes the same shell + scrollback). A requested id
   * that names an *exited* entry reports that explicitly so the caller can
   * tell the client the session really ended (never silently reincarnated —
   * the user may have typed `exit` on purpose). Every other case — id
   * missing from the registry entirely (daemon restarted and forgot it, a
   * stale id from a reload, a create/attach race) or no id supplied at all —
   * mints a fresh pty and attaches to it instead of failing. When a
   * requested id is supplied but unknown, the new entry reuses that exact
   * id so the caller's existing bookkeeping (tab/URL/list-cache key) keeps
   * working with zero protocol changes.
   */
  attachOrCreate(id: string | undefined, viewer: Viewer): AttachOrCreateResult
  /**
   * The protocol-v2 entry point (`?v=2`): the same lookup-or-create, with a
   * byte-exact stream. The registry sends `start` and then the bytes from the
   * offset it names; a client that names an offset and epoch resumes there.
   * Returns `null` when the connection was closed at once: the shell had
   * exited, or a newer connection of the same window is already attached.
   */
  attachTerminal(
    id: string | undefined,
    params: TerminalConnectParams,
    conn: TerminalConnection,
  ): { id: string; handle: TerminalAttachHandle } | null
}

export type AttachOrCreateResult =
  | { kind: 'attached'; meta: KortixPtyMeta; handle: PtyAttachHandle }
  | { kind: 'created'; meta: KortixPtyMeta; handle: PtyAttachHandle }
  | { kind: 'exited'; meta: KortixPtyMeta }

/** How long an exited terminal stays listed, so a client that reconnects late still learns its exit code. */
const EXITED_ENTRY_TTL_MS = 10 * 60_000
/**
 * How long the daemon waits for a client to close its socket after `exit`.
 * The client closes when it has read `exit`. A close sent in the same instant
 * as the last frames can overtake them at a proxy between the two.
 */
const EXIT_CLOSE_GRACE_MS = 1000
/** A shell that ends sooner than this after its spawn died at once, not because a person typed `exit`. */
const QUICK_DEATH_MS = 1000
/** After this many quick deaths in a row the terminal ends instead of restarting a shell that cannot run. */
const MAX_QUICK_DEATHS = 3
/** `ECHO` in termios `c_lflag`: the same bit on Linux and macOS. */
const TERMIOS_ECHO = 0o10
/** One binary frame carries at most this much. */
const TERMINAL_FRAME_BYTES = 64 * 1024

/**
 * The foreground process group of the shell's terminal, from
 * `/proc/<pid>/stat` (field 8, `tpgid`). `null` off Linux or when the shell
 * is gone.
 */
function foregroundGroup(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // The command name (field 2) may contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const tpgid = Number(fields[5])
    return Number.isInteger(tpgid) && tpgid > 0 ? tpgid : null
  } catch {
    return null
  }
}

/**
 * In-memory PTY registry, owned for the life of the daemon process (a
 * sandbox restart naturally kills every pty in it anyway). Entries persist across
 * `server.reload()` config hot-swaps — the registry is constructed once in
 * `startProxy` and threaded through, never rebuilt on reload.
 */
export interface PtyRegistryHooks {
  /** A person attached to a terminal (either protocol). Called without waiting. */
  onAttach?: () => void
}

export function createPtyRegistry(cfg: Config, hooks: PtyRegistryHooks = {}): PtyRegistry {
  const entries = new Map<string, PtyEntry>()

  function attached(): void {
    try {
      hooks.onAttach?.()
    } catch (err) {
      logger.warn('[pty] attach hook failed', { err: (err as Error).message })
    }
  }

  /** The one place a `KortixPtyMeta` is built from a live entry. */
  function snapshot(entry: PtyEntry): KortixPtyMeta {
    return {
      ...entry.meta,
      attachedViewers: entry.viewers.size + entry.clients.size,
      idleMs: Date.now() - entry.lastActivityAt,
    }
  }

  /**
   * Send a client everything it may have: up to `total`, and never more than
   * the window past its last acknowledgement. A client older than the ring
   * starts again from a fresh position.
   */
  function pump(entry: PtyEntry, client: TerminalClient, ignoreWindow = false): void {
    while (!client.closed && client.cursor < entry.ring.total) {
      const room = ignoreWindow ? TERMINAL_FRAME_BYTES : TERMINAL_WINDOW_BYTES - (client.cursor - client.acked)
      if (room <= 0) return
      const bytes = entry.ring.read(client.cursor, Math.min(room, TERMINAL_FRAME_BYTES))
      if (bytes === null) {
        start(entry, client, 'gap')
        continue
      }
      try { client.conn.sendBytes(bytes) } catch {}
      client.cursor += bytes.byteLength
    }
  }

  /** The modes of the terminal at `offset`, which the ring must hold. */
  function modesAt(entry: PtyEntry, offset: number): TerminalModes {
    if (offset >= entry.ring.total) return entry.modes.modes
    const tracker = new TerminalModeTracker(entry.baseModes.modes)
    for (let at = entry.ring.base; at < offset; ) {
      const bytes = entry.ring.read(at, Math.min(offset - at, TERMINAL_FRAME_BYTES))
      if (!bytes || bytes.byteLength === 0) break
      tracker.observe(bytes)
      at += bytes.byteLength
    }
    return tracker.modes
  }

  /** Make the foreground program redraw: it missed nothing it can print again, but the client's screen is empty. */
  function repaint(entry: PtyEntry): void {
    const group = foregroundGroup(entry.meta.pid)
    if (group !== null) {
      try {
        process.kill(-group, 'SIGWINCH')
        return
      } catch {}
    }
    // No /proc (a non-Linux dev host): a size change and back sends the signal.
    try {
      entry.proc.terminal?.resize(entry.cols, Math.max(1, entry.rows - 1))
      entry.proc.terminal?.resize(entry.cols, entry.rows)
    } catch {}
  }

  /** Name the offset this client continues from and send `start`. */
  function start(entry: PtyEntry, client: TerminalClient, reason: TerminalStartReason, from?: number): void {
    const onAltScreen = entry.modes.modes.altScreen !== 0
    const offset =
      from ?? (onAltScreen ? entry.ring.total : entry.ring.freshStart(TERMINAL_FRESH_REPLAY_BYTES))
    client.cursor = offset
    client.acked = offset
    try {
      client.conn.sendMessage({
        t: 'start',
        id: entry.meta.id,
        epoch: entry.meta.epoch,
        from: offset,
        total: entry.ring.total,
        reason,
        modes: modesAt(entry, offset),
        cols: entry.cols,
        rows: entry.rows,
      })
    } catch {}
    if (reason !== 'resume' && onAltScreen && entry.meta.status === 'running') repaint(entry)
  }

  function output(entry: PtyEntry, bytes: Uint8Array): void {
    entry.modes.observe(bytes)
    entry.ring.append(bytes, entry.modes.atBoundary)
    entry.lastActivityAt = Date.now()
    for (const client of entry.clients) pump(entry, client)
    if (entry.viewers.size === 0) {
      // Keep the decoder in step, so a later viewer never starts mid-character.
      entry.decoder.decode(bytes, { stream: true })
      return
    }
    const chunk = entry.decoder.decode(bytes, { stream: true })
    if (!chunk) return
    for (const viewer of entry.viewers) {
      try { viewer.onData(chunk) } catch {}
    }
  }

  /**
   * Where a connecting client continues: at the byte it names when this is
   * the shell it was reading and the ring still holds that byte, else from a
   * fresh position with the reason why.
   */
  function begin(entry: PtyEntry, client: TerminalClient, params: TerminalConnectParams, existed: boolean): void {
    if (params.from === undefined) {
      start(entry, client, 'fresh')
    } else if (!existed || params.epoch !== entry.meta.epoch || params.from > entry.ring.total) {
      start(entry, client, 'new')
    } else if (params.from < entry.ring.base) {
      start(entry, client, 'gap')
    } else {
      start(entry, client, 'resume', params.from)
    }
  }

  /** Tell a protocol-v2 client the shell ended, and close once it had time to read that. */
  function sendExit(entry: PtyEntry, conn: TerminalConnection): void {
    try { conn.sendMessage({ t: 'exit', code: entry.meta.exitCode ?? null, signal: entry.exitSignal ?? null }) } catch {}
    const reason = exitReason(entry.meta.exitCode)
    setTimeout(() => {
      try { conn.close(1000, reason) } catch {}
    }, EXIT_CLOSE_GRACE_MS)
  }

  function exitReason(exitCode: number | null | undefined): string {
    return `pty exited${exitCode === null || exitCode === undefined ? '' : ` (${exitCode})`}`
  }

  /**
   * The shell ended. An interactive shell starts again in the same terminal:
   * every attached client keeps its connection and its scrollback, and reads
   * one dim line and the new prompt. A command, a removed terminal, or a shell
   * that keeps dying at once ends the terminal.
   */
  function shellEnded(entry: PtyEntry, exitCode: number | null, signal: string | null): void {
    if (entry.removed || !entry.restartable) return finish(entry, exitCode, signal)
    entry.quickDeaths = Date.now() - entry.spawnedAt < QUICK_DEATH_MS ? entry.quickDeaths + 1 : 0
    if (entry.quickDeaths >= MAX_QUICK_DEATHS) return finish(entry, exitCode, signal)
    for (const client of entry.clients) {
      pump(entry, client, true)
      try { client.conn.sendMessage({ t: 'restart', code: exitCode, signal }) } catch {}
    }
    const why = signal ?? (exitCode === null ? '' : String(exitCode))
    const leaveAltScreen = entry.modes.modes.altScreen !== 0 ? '\x1b[?1049l' : ''
    output(entry, new TextEncoder().encode(`${leaveAltScreen}\r\n\x1b[2mShell exited${why ? ` (${why})` : ''} · new shell\x1b[0m\r\n`))
    spawnShell(entry)
    logger.info('[pty] shell restarted', { id: entry.meta.id, exitCode, signal, pid: entry.meta.pid })
  }

  function finish(entry: PtyEntry, exitCode: number | null, signal: string | null): void {
    entry.meta.status = 'exited'
    entry.exitedAt = Date.now()
    if (exitCode !== null) entry.meta.exitCode = exitCode
    if (signal !== null) entry.exitSignal = signal
    for (const viewer of entry.viewers) {
      try { viewer.onExit(exitCode) } catch {}
    }
    entry.viewers.clear()
    for (const client of entry.clients) {
      // The last output of a shell matters ("logout", a failing command's error): send it all.
      pump(entry, client, true)
      client.closed = true
      sendExit(entry, client.conn)
    }
    entry.clients.clear()
  }

  // Shared by `create()` (HTTP — always mints a fresh id) and
  // `attachOrCreate()` (WS lookup-or-create — reuses the requested id when
  // one was supplied, so a caller reconnecting after a registry loss keeps
  // its existing tab/URL/list-cache key working unmodified).
  function spawnEntry(
    id: string,
    opts: PtySpawnOptions,
    size: { cols: number; rows: number } = { cols: 80, rows: 24 },
  ): PtyEntry {
    const command = opts.command?.trim() || process.env.SHELL || '/bin/bash'
    const args = opts.args ?? (opts.command ? [] : ['-l'])
    const cwd = opts.cwd || cfg.workspace
    // A person's terminal: the computer-link shims first on PATH and BROWSER
    // (`xclip`, `open <url>` reach the person's computer) and `claude` signed in.
    const env: Record<string, string | undefined> = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      ...personTerminalEnv(process.env),
      ...(opts.env ?? {}),
    }
    for (const name of Object.keys(env)) if (env[name] === undefined) delete env[name]

    const baseModes = new TerminalModeTracker()
    const entry: PtyEntry = {
      meta: {
        id,
        title: opts.title?.trim() || command,
        command,
        args,
        cwd,
        status: 'running',
        pid: 0,
        epoch: randomUUID().replace(/-/g, ''),
      },
      proc: undefined as unknown as ReturnType<typeof Bun.spawn>,
      ring: new ByteRing(TERMINAL_RING_BYTES, (dropped) => baseModes.observe(dropped)),
      modes: new TerminalModeTracker(),
      baseModes,
      decoder: new TextDecoder(),
      cols: size.cols,
      rows: size.rows,
      viewers: new Set(),
      clients: new Set(),
      lastActivityAt: Date.now(),
      spawn: { command, args, cwd, env: env as Record<string, string>, echo: opts.echo !== false },
      restartable: !opts.command,
      spawnedAt: 0,
      quickDeaths: 0,
    }
    spawnShell(entry)
    entries.set(id, entry)
    return entry
  }

  /** Start the entry's process at its current size. Its output goes to the entry's ring. */
  function spawnShell(entry: PtyEntry): void {
    const { command, args, cwd, env, echo } = entry.spawn
    const proc = Bun.spawn([command, ...args], {
      cwd,
      env,
      onExit: (_subprocess, exitCode, signalCode) => {
        // The PTY's last read can arrive after the exit: let it land first.
        setTimeout(() => shellEnded(entry, exitCode, signalCode === null ? null : String(signalCode)), 20)
      },
      terminal: {
        cols: entry.cols,
        rows: entry.rows,
        name: 'xterm-256color',
        data: (_terminal, data) => {
          // Bun reuses the read buffer: the ring keeps its own copy.
          output(entry, new Uint8Array(data))
        },
      },
    })

    // Before any client can send input: the flag is set in the same tick as the spawn.
    if (!echo && proc.terminal) proc.terminal.localFlags &= ~TERMIOS_ECHO

    entry.proc = proc
    entry.meta.pid = proc.pid
    entry.spawnedAt = Date.now()
  }

  function resize(entry: PtyEntry, cols: number, rows: number): void {
    if (cols === entry.cols && rows === entry.rows) return
    entry.cols = cols
    entry.rows = rows
    try { entry.proc.terminal?.resize(cols, rows) } catch {}
  }

  function write(entry: PtyEntry, data: string | Uint8Array): void {
    entry.lastActivityAt = Date.now()
    try { entry.proc.terminal?.write(data) } catch {}
  }

  function buildHandle(entry: PtyEntry, viewer: Viewer): PtyAttachHandle {
    entry.viewers.add(viewer)
    attached()
    // Attaching is itself evidence someone is here, even before they type —
    // otherwise a viewer that opens a long-idle pty and just looks at it
    // would find it still counted "abandoned" until the first keystroke.
    entry.lastActivityAt = Date.now()
    const from = entry.ring.freshStart(TERMINAL_FRESH_REPLAY_BYTES)
    const replay = entry.ring.read(from, TERMINAL_FRESH_REPLAY_BYTES)
    return {
      replay: replay ? new TextDecoder().decode(replay) : '',
      write: (data) => write(entry, data),
      resize: (cols, rows) => resize(entry, cols, rows),
      detach: () => {
        entry.viewers.delete(viewer)
      },
    }
  }

  /** Forget terminals whose shell ended long ago. */
  function purgeExited(): void {
    const cutoff = Date.now() - EXITED_ENTRY_TTL_MS
    for (const [id, entry] of entries) {
      if (entry.meta.status === 'exited' && (entry.exitedAt ?? 0) < cutoff) entries.delete(id)
    }
  }

  return {
    list() {
      purgeExited()
      // Running terminals first: a client that takes the first entry gets a live shell.
      const all = [...entries.values()].map(snapshot)
      return [...all.filter((e) => e.status === 'running'), ...all.filter((e) => e.status !== 'running')]
    },

    create(opts) {
      const id = `kpty_${randomUUID().replace(/-/g, '')}`
      const entry = spawnEntry(id, opts)
      logger.info('[pty] created', { id, command: entry.meta.command, args: entry.meta.args, cwd: entry.meta.cwd, pid: entry.meta.pid })
      return snapshot(entry)
    },

    update(id, opts) {
      const entry = entries.get(id)
      if (!entry || entry.meta.status !== 'running') return null
      if (opts.title !== undefined) entry.meta.title = opts.title
      if (opts.size) resize(entry, opts.size.cols, opts.size.rows)
      return snapshot(entry)
    },

    remove(id) {
      const entry = entries.get(id)
      if (!entry) return false
      entry.removed = true
      try { entry.proc.terminal?.close() } catch {}
      try { entry.proc.kill() } catch {}
      entries.delete(id)
      logger.info('[pty] removed', { id })
      return true
    },

    attach(id, viewer) {
      const entry = entries.get(id)
      if (!entry || entry.meta.status !== 'running') return null
      return buildHandle(entry, viewer)
    },

    attachOrCreate(id, viewer) {
      const entry = id ? entries.get(id) : undefined
      if (entry) {
        if (entry.meta.status === 'running') {
          return { kind: 'attached', meta: snapshot(entry), handle: buildHandle(entry, viewer) }
        }
        // Present but exited: the shell really ended (e.g. the user typed
        // `exit`). Report it plainly instead of silently reincarnating a
        // session the user may have deliberately closed.
        return { kind: 'exited', meta: snapshot(entry) }
      }

      // Id missing entirely (never existed, a stale id surviving a registry
      // loss, a create/attach race) or no id supplied at all — a normal
      // "open a terminal" always succeeds with a working shell. Reuse the
      // requested id when present so the caller's existing bookkeeping
      // (tab/URL/list-cache key) keeps working with zero protocol changes.
      const newId = id || `kpty_${randomUUID().replace(/-/g, '')}`
      const created = spawnEntry(newId, {})
      logger.info('[pty] lookup-or-create minted a new pty', {
        requestedId: id ?? null,
        id: newId,
        pid: created.meta.pid,
      })
      return { kind: 'created', meta: snapshot(created), handle: buildHandle(created, viewer) }
    },

    attachTerminal(id, params, conn) {
      const { window, n } = splitTerminalClientId(params.client)
      let entry = id ? entries.get(id) : undefined
      if (entry && entry.meta.status !== 'running') {
        // The shell ended. The client still gets the output it has not seen,
        // then the exit code: a command that finishes before its client
        // connects loses nothing.
        const late: TerminalClient = { window, n, conn, cursor: 0, acked: 0, closed: false }
        begin(entry, late, params, true)
        pump(entry, late, true)
        sendExit(entry, conn)
        return null
      }

      const existed = entry !== undefined
      if (!entry) {
        const newId = id || `kpty_${randomUUID().replace(/-/g, '')}`
        entry = spawnEntry(newId, {}, { cols: params.cols, rows: params.rows })
        logger.info('[pty] lookup-or-create minted a new pty', { requestedId: id ?? null, id: newId, pid: entry.meta.pid })
      }
      const live = entry

      // One window holds one connection. The newest wins: a socket the client
      // gave up on may still be open here, and its input must not be typed.
      for (const other of live.clients) {
        if (other.window !== window) continue
        if (other.n >= n) {
          try { conn.close(TERMINAL_CLOSE_SUPERSEDED, 'superseded') } catch {}
          return null
        }
        other.closed = true
        live.clients.delete(other)
        try { other.conn.close(TERMINAL_CLOSE_SUPERSEDED, 'superseded') } catch {}
      }

      resize(live, params.cols, params.rows)
      live.lastActivityAt = Date.now()
      attached()
      const client: TerminalClient = { window, n, conn, cursor: 0, acked: 0, closed: false }
      live.clients.add(client)

      begin(live, client, params, existed)
      pump(live, client)

      return {
        id: live.meta.id,
        handle: {
          write: (data) => {
            if (!client.closed) write(live, data)
          },
          message: (text) => {
            if (client.closed) return
            const message = parseTerminalClientMessage(text)
            if (!message) return
            if (message.t === 'ack') {
              client.acked = Math.max(client.acked, Math.min(message.offset, client.cursor))
              pump(live, client)
            } else if (message.t === 'resize') {
              resize(live, message.cols, message.rows)
            } else {
              try { conn.sendMessage({ t: 'pong', n: message.n }) } catch {}
            }
          },
          detach: () => {
            client.closed = true
            live.clients.delete(client)
          },
        },
      }
    },
  }
}

/**
 * `/kortix/pty` — Kortix's own PTY implementation, independent of the agent
 * runtime. `/kortix/*` is
 * exempted from the global auth middleware in app/server.ts, so — like every
 * sibling user-facing router here (`refresh.ts`, `abort.ts`) — every route
 * verifies `X-Kortix-User-Context` itself.
 */
export function createPtyRouter(cfg: Config, registry: PtyRegistry): Hono {
  const app = new Hono()

  app.use('*', async (c, next) => {
    if (!cfg.sandboxToken) {
      return c.json({ error: 'daemon not configured', detail: 'KORTIX_TOKEN unset' }, 503)
    }
    const auth = verifyKortixUserContext(c.req.header(KORTIX_USER_CONTEXT_HEADER), cfg.sandboxToken)
    if (!auth.ok) {
      logger.warn('[pty] reject', { reason: auth.reason })
      return c.json({ error: 'unauthorized', reason: auth.reason }, 401)
    }
    return next()
  })

  app.get('/', (c) => c.json(registry.list()))

  app.post('/', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      command?: unknown
      args?: unknown
      cwd?: unknown
      title?: unknown
      env?: unknown
      echo?: unknown
    }
    if (body.command !== undefined && typeof body.command !== 'string') {
      return c.json({ error: 'command must be a string' }, 400)
    }
    if (body.args !== undefined && (!Array.isArray(body.args) || body.args.some((a) => typeof a !== 'string'))) {
      return c.json({ error: 'args must be a string[]' }, 400)
    }
    try {
      const created = registry.create({
        command: body.command as string | undefined,
        args: body.args as string[] | undefined,
        cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
        title: typeof body.title === 'string' ? body.title : undefined,
        env:
          body.env && typeof body.env === 'object' && !Array.isArray(body.env)
            ? (body.env as Record<string, string>)
            : undefined,
        echo: body.echo === false ? false : undefined,
      })
      return c.json(created)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[pty] create failed', err)
      return c.json({ error: 'pty create failed', message }, 500)
    }
  })

  app.patch('/:id', async (c) => {
    const id = c.req.param('id')
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: unknown
      size?: unknown
    }
    const size =
      body.size && typeof body.size === 'object'
        ? (body.size as { rows?: unknown; cols?: unknown })
        : undefined
    if (size && (typeof size.rows !== 'number' || typeof size.cols !== 'number')) {
      return c.json({ error: 'size must be { rows: number, cols: number }' }, 400)
    }
    const updated = registry.update(id, {
      title: typeof body.title === 'string' ? body.title : undefined,
      size: size as { rows: number; cols: number } | undefined,
    })
    if (!updated) return c.json({ error: 'not found' }, 404)
    return c.json(updated)
  })

  app.delete('/:id', (c) => {
    const removed = registry.remove(c.req.param('id'))
    if (!removed) return c.json({ error: 'not found' }, 404)
    return c.json({ ok: true })
  })

  return app
}
