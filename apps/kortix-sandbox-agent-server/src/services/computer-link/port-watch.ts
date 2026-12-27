/**
 * The sandbox's ports on the person's computer: the watcher reads the
 * listeners, passes them through the gate, and sends PORTS on every change
 * (and the whole list right after each HELLO).
 *
 * A new listener while no computer is linked asks for a link: a dev server
 * the agent starts in a chat reaches the person's `localhost` without them
 * opening a terminal. The requester's backoff still applies.
 */
import { ComputerFrameKind, type ComputerPort } from '@kortix/api-contract/computer-link'
import type { ComputerLink } from './link'
import { PortGate, type PortSnapshot } from './ports'

/** How often the listeners are read while a computer is linked. */
export const PORT_POLL_MS = 250
/** How often while none is: only to notice a new listener. */
export const PORT_POLL_UNLINKED_MS = 1_000

const encoder = new TextEncoder()

export interface PortWatch {
  /** Start reading the listeners (idempotent). */
  start(): void
  /** The offered ports, ascending. */
  offered(): ComputerPort[]
  isOffered(port: number): boolean
  stop(): void
}

export function watchPorts(
  link: ComputerLink,
  read: (owners: boolean) => PortSnapshot,
  opts: { pollMs?: number; unlinkedPollMs?: number } = {},
): PortWatch {
  const pollMs = opts.pollMs ?? PORT_POLL_MS
  const unlinkedPollMs = opts.unlinkedPollMs ?? PORT_POLL_UNLINKED_MS
  const gate = new PortGate()
  const info = new Map<number, ComputerPort>()
  /** The listeners at the first read: they were there before the daemon, not new. */
  let baseline: Set<number> | null = null
  let lastSent = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let started = false

  const offered = (): ComputerPort[] => [...gate.offered].sort((a, b) => a - b).map((port) => info.get(port) ?? { port })

  function sendPorts(force: boolean): void {
    if (!link.linked()) return
    const body = JSON.stringify({ ports: offered() })
    if (!force && body === lastSent) return
    if (link.send(ComputerFrameKind.PORTS, 0, encoder.encode(body))) lastSent = body
  }

  function tick(): void {
    let snapshot: PortSnapshot
    try {
      // Who owns a port matters only for what the computer is told.
      snapshot = read(link.linked())
    } catch {
      return
    }
    const listening = new Set(snapshot.ports.keys())
    const { offer } = gate.step(Date.now(), listening, snapshot.ephemeral)
    for (const [port, described] of snapshot.ports) info.set(port, described)
    for (const port of [...info.keys()]) if (!gate.offered.has(port) && !listening.has(port)) info.delete(port)
    if (baseline === null) {
      baseline = listening
    } else {
      // A listener that went away and came back (a restarted dev server) is new again.
      for (const port of [...baseline]) if (!listening.has(port)) baseline.delete(port)
      if (!link.linked() && offer.some((port) => !baseline!.has(port))) void link.ready(0)
    }
    sendPorts(false)
  }

  function loop(): void {
    if (stopped) return
    tick()
    timer = setTimeout(loop, link.linked() ? pollMs : unlinkedPollMs)
    // The watcher alone never keeps the process alive.
    timer.unref?.()
  }

  // A new link reads at once and sends the whole list, then polls at the linked pace.
  const unsubscribe = link.onHello(() => {
    if (!started || stopped) return
    if (timer) clearTimeout(timer)
    lastSent = ''
    loop()
  })
  const unsubscribeDown = link.onDown(() => {
    lastSent = ''
  })

  return {
    start() {
      if (started || stopped) return
      started = true
      loop()
    },
    offered,
    isOffered: (port) => gate.offered.has(port),
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      unsubscribe()
      unsubscribeDown()
    },
  }
}
