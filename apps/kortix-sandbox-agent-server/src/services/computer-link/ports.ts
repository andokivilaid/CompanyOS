/**
 * The sandbox's listening ports, as the person's computer gets them: which
 * TCP listeners exist (`/proc/net/tcp`, `/proc/net/tcp6`), who owns each
 * (`/proc/<pid>/fd`), and the gate that keeps short-lived listeners out.
 *
 * The parsing and the gate are pure (text and time in, ports out); the
 * watcher (`watchPorts`) reads `/proc` on a timer.
 */
import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import { COMPUTER_PORT_MIN, type ComputerPort } from '@kortix/api-contract/computer-link'

/** The image's fixed listeners: the session desktop stream (voxl, `DESKTOP_PORT` in apps/sandbox/entrypoint.sh). */
export const IMAGE_PORTS: readonly number[] = [6901]
/** Ports offered at once: the dev servers' range. */
export const DEV_PORTS: readonly [number, number] = [3000, 9999]
/** Linux's default `ip_local_port_range`, when the file is missing. */
export const DEFAULT_EPHEMERAL: readonly [number, number] = [32768, 60999]

export interface GateTiming {
  /** A port outside the dev and ephemeral ranges listens this long before it is offered. */
  debounceMs: number
  /** A port in the ephemeral range listens this long before it is offered. */
  ephemeralHoldMs: number
  /** An offered port that stops listening stays offered this long (a dev server restarting). */
  dropGraceMs: number
}

export const GATE_TIMING: GateTiming = { debounceMs: 1_000, ephemeralHoldMs: 3_000, dropGraceMs: 2_000 }

export interface Listener {
  port: number
  /** `0.0.0.0`, `127.0.0.1`, `::`, `::1`, … */
  address: string
  inode: number
  uid: number
}

const LISTEN = '0A'

/** The 4 bytes of one `/proc` address word (`%08X` of the host's u32, little endian on x86 and arm64). */
function wordBytes(hex: string): number[] {
  const n = Number.parseInt(hex, 16)
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]
}

function parseAddress(hex: string): string | null {
  if (hex.length === 8) return wordBytes(hex).join('.')
  if (hex.length !== 32) return null
  const bytes: number[] = []
  for (let i = 0; i < 4; i++) bytes.push(...wordBytes(hex.slice(i * 8, i * 8 + 8)))
  // An IPv4-mapped address (`::ffff:127.0.0.1`) is the IPv4 address.
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12).join('.')
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16))
  const full = groups.join(':')
  if (full === '0:0:0:0:0:0:0:0') return '::'
  if (full === '0:0:0:0:0:0:0:1') return '::1'
  return full
}

/** Every LISTEN row of `/proc/net/tcp` or `/proc/net/tcp6` text. */
export function parseListeners(text: string): Listener[] {
  const out: Listener[] = []
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/)
    if (f.length < 10 || f[3] !== LISTEN) continue
    const colon = f[1]!.lastIndexOf(':')
    if (colon < 0) continue
    const port = Number.parseInt(f[1]!.slice(colon + 1), 16)
    const address = parseAddress(f[1]!.slice(0, colon))
    if (!address || !Number.isInteger(port) || port <= 0) continue
    out.push({ port, address, uid: Number(f[7]) || 0, inode: Number(f[9]) || 0 })
  }
  return out
}

/** A listener the computer can reach through `127.0.0.1` or `::1`: loopback or all addresses. */
export function reachable(address: string): boolean {
  return address === '0.0.0.0' || address === '::' || address === '::1' || address.startsWith('127.')
}

/** `ip_local_port_range` text (`32768\t60999`). */
export function parsePortRange(text: string): [number, number] | null {
  const [lo, hi] = text.trim().split(/\s+/).map(Number)
  return Number.isInteger(lo) && Number.isInteger(hi) && lo! <= hi! ? [lo!, hi!] : null
}

const inRange = (port: number, [lo, hi]: readonly [number, number]) => port >= lo && port <= hi

/** How long `port` must listen before it is offered. */
export function holdFor(port: number, ephemeral: readonly [number, number], timing: GateTiming = GATE_TIMING): number {
  if (inRange(port, DEV_PORTS)) return 0
  if (inRange(port, ephemeral)) return timing.ephemeralHoldMs
  return timing.debounceMs
}

/**
 * The noise filter between the listeners and the offered ports. `step` takes
 * the listening ports now and answers the offered set; the gate keeps when
 * each port was first seen and when each offered port went away.
 */
export class PortGate {
  private firstSeen = new Map<number, number>()
  private goneSince = new Map<number, number>()
  readonly offered = new Set<number>()

  constructor(
    private readonly timing: GateTiming = GATE_TIMING,
  ) {}

  /** Returns the ports offered and dropped by this step. */
  step(now: number, listening: ReadonlySet<number>, ephemeral: readonly [number, number]): { offer: number[]; drop: number[] } {
    const offer: number[] = []
    const drop: number[] = []
    for (const port of [...this.firstSeen.keys()]) if (!listening.has(port) || this.offered.has(port)) this.firstSeen.delete(port)
    for (const port of listening) {
      if (this.offered.has(port)) {
        this.goneSince.delete(port)
        continue
      }
      const first = this.firstSeen.get(port) ?? now
      this.firstSeen.set(port, first)
      if (now - first >= holdFor(port, ephemeral, this.timing)) {
        this.firstSeen.delete(port)
        this.offered.add(port)
        offer.push(port)
      }
    }
    for (const port of [...this.offered]) {
      if (listening.has(port)) continue
      const gone = this.goneSince.get(port) ?? now
      this.goneSince.set(port, gone)
      if (now - gone >= this.timing.dropGraceMs) {
        this.goneSince.delete(port)
        this.offered.delete(port)
        drop.push(port)
      }
    }
    return { offer: offer.sort((a, b) => a - b), drop: drop.sort((a, b) => a - b) }
  }
}

/** Which pid holds each socket inode: `/proc/<pid>/fd/*` → `socket:[inode]`. Only processes this user may read. */
export function socketOwners(procRoot: string, inodes: ReadonlySet<number>): Map<number, number> {
  const out = new Map<number, number>()
  if (inodes.size === 0) return out
  let pids: string[]
  try {
    pids = readdirSync(procRoot).filter((name) => /^\d+$/.test(name))
  } catch {
    return out
  }
  for (const pid of pids) {
    let fds: string[]
    try {
      fds = readdirSync(join(procRoot, pid, 'fd'))
    } catch {
      continue
    }
    for (const fd of fds) {
      let target: string
      try {
        target = readlinkSync(join(procRoot, pid, 'fd', fd))
      } catch {
        continue
      }
      const match = /^socket:\[(\d+)\]$/.exec(target)
      if (match && inodes.has(Number(match[1])) && !out.has(Number(match[1]))) out.set(Number(match[1]), Number(pid))
    }
    if (out.size === inodes.size) break
  }
  return out
}

/** `comm` and the command line (program by its base name, at most 200 characters) of a pid. */
export function describeProcess(procRoot: string, pid: number): { name?: string; cmd?: string } {
  const out: { name?: string; cmd?: string } = {}
  try {
    const name = readFileSync(join(procRoot, String(pid), 'comm'), 'utf8').trim()
    if (name) out.name = name.slice(0, 64)
  } catch {}
  try {
    const args = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean)
    if (args[0]) args[0] = args[0].split('/').pop() ?? args[0]
    const cmd = args.join(' ').slice(0, 200)
    if (cmd) out.cmd = cmd
  } catch {}
  return out
}

/** A listener the sandbox keeps to itself, judged by its owner. */
export function isPlatformProcess(owner: { pid: number; cmd?: string }, daemonPid: number): boolean {
  if (owner.pid === daemonPid) return true
  // The sandbox's own browser automation (agent-browser's Chrome) listens on a random port for CDP.
  return owner.cmd?.includes('--remote-debugging-port') === true
}

export interface PortSnapshot {
  /** The ports the computer may get now, before the gate: reachable, at or above the minimum, not excluded. */
  ports: Map<number, ComputerPort>
  ephemeral: [number, number]
}

export interface PortReaderOptions {
  procRoot?: string
  /** The daemon's pid: every listener it owns stays in the sandbox. */
  daemonPid?: number
  /** Ports never offered: the daemon's own and the image's fixed ones. */
  excluded: () => Iterable<number>
}

/**
 * Read the listeners now. Owners are looked up only for inodes not seen
 * before (a scan of every process's fds is the expensive part), and only
 * when `owners` is set: while no computer is linked the watcher needs the
 * port numbers alone.
 */
export function createPortReader(opts: PortReaderOptions): (owners?: boolean) => PortSnapshot {
  const procRoot = opts.procRoot ?? '/proc'
  const daemonPid = opts.daemonPid ?? process.pid
  const known = new Map<number, { platform: boolean; name?: string; cmd?: string }>()
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }
  return (withOwners = true) => {
    const excluded = new Set(opts.excluded())
    const listeners = [...parseListeners(read(join(procRoot, 'net/tcp'))), ...parseListeners(read(join(procRoot, 'net/tcp6')))].filter(
      (l) => l.port >= COMPUTER_PORT_MIN && reachable(l.address) && !excluded.has(l.port),
    )
    const unknown = new Set(withOwners ? listeners.map((l) => l.inode).filter((inode) => inode !== 0 && !known.has(inode)) : [])
    const owners = socketOwners(procRoot, unknown)
    for (const inode of unknown) {
      const pid = owners.get(inode)
      if (pid === undefined) {
        known.set(inode, { platform: false })
        continue
      }
      const described = describeProcess(procRoot, pid)
      known.set(inode, { platform: isPlatformProcess({ pid, cmd: described.cmd }, daemonPid), ...described })
    }
    const live = new Set(listeners.map((l) => l.inode))
    for (const inode of [...known.keys()]) if (!live.has(inode)) known.delete(inode)
    const ports = new Map<number, ComputerPort>()
    const platform = new Set<number>()
    for (const l of listeners) {
      const owner = known.get(l.inode)
      // A port any of whose sockets the platform owns stays in the sandbox.
      if (owner?.platform) {
        platform.add(l.port)
        ports.delete(l.port)
        continue
      }
      if (platform.has(l.port) || ports.has(l.port)) continue
      ports.set(l.port, { port: l.port, ...(owner?.name ? { name: owner.name } : {}), ...(owner?.cmd ? { cmd: owner.cmd } : {}) })
    }
    return { ports, ephemeral: parsePortRange(read(join(procRoot, 'sys/net/ipv4/ip_local_port_range'))) ?? [...DEFAULT_EPHEMERAL] }
  }
}
