/**
 * The computer link as the daemon holds it: the link, the sandbox's ports on
 * the computer (the watcher, the streams, the reverse ports, the computer's
 * FORWARDED answer), the state of the `/computer` mount, and the one status
 * builder `GET /kortix/computer` and `kortixd local status --json` answer with.
 *
 * This file does not import the mount: `index.ts` starts it (daemon start
 * only), so the HTTP server and its tests never touch `/computer`.
 */
import { ComputerFrameKind, parseComputerForwarded, type ComputerLinkStatus, type ComputerPort } from '@kortix/api-contract/computer-link'
import { createComputerLink, isApiReason, type ComputerLink, type ComputerLinkOptions } from './link'
import { watchPorts, type PortWatch } from './port-watch'
import { createPortReader, IMAGE_PORTS } from './ports'
import type { RequesterConfig, Unavailable } from './requester'
import { createReversePorts, type ReversePorts } from './reverse'
import { createStreamMux, type StreamMux } from './streams'

export interface MountState {
  state: 'mounted' | 'failed' | 'none'
  detail?: string
  /** Mapped paths, in the order they were mapped. */
  mapped: string[]
}

export interface ComputerLinkServiceOptions extends ComputerLinkOptions {
  /** Ports never offered to the computer: the daemon's own listeners (its pid's are excluded too). */
  excludedPorts?: () => Iterable<number>
  /** How often the listeners are read while linked, and while not. */
  portPollMs?: number
  portPollUnlinkedMs?: number
}

/** A sandbox port and where it is on the computer. */
export interface SandboxPort extends ComputerPort {
  /** The port on the computer's localhost, once the computer said. */
  local?: number
}

export interface ComputerLinkService {
  link: ComputerLink
  mount: MountState
  ports: PortWatch
  streams: StreamMux
  reverse: ReversePorts
  /** Start watching the sandbox's ports (the HTTP server does, once it serves the link). */
  start(): void
  /** The offered sandbox ports and where each is on the computer. */
  sandboxPorts(): SandboxPort[]
  /** What the person sees: the web header, the TUI, `kortixd local status --json`. */
  status(): ComputerLinkStatus
  /**
   * Why there is no computer, including the daemon's own reasons that the
   * status contract does not carry (an API without the route, no control
   * plane, a failed request, a dial that never came).
   */
  reason(): Unavailable | null
  stop(): void
}

const decoder = new TextDecoder()

export function createComputerLinkService(config: RequesterConfig, opts: ComputerLinkServiceOptions = {}): ComputerLinkService {
  const link = createComputerLink(config, opts)
  const mount: MountState = { state: 'none', mapped: [] }
  const forwarded = new Map<number, number>()
  let reverse: ReversePorts | null = null
  const read = createPortReader({
    excluded: () => [...(opts.excludedPorts?.() ?? []), ...IMAGE_PORTS, ...(reverse?.boundPorts() ?? [])],
  })
  const ports = watchPorts(link, read, { pollMs: opts.portPollMs, unlinkedPollMs: opts.portPollUnlinkedMs })
  const streams = createStreamMux(link, { isOffered: (port) => ports.isOffered(port) })
  reverse = createReversePorts(link, streams)

  const unsubscribeFrame = link.onFrame((frame) => {
    if (frame.kind !== ComputerFrameKind.FORWARDED) return
    let parsed: ReturnType<typeof parseComputerForwarded> = null
    try {
      parsed = parseComputerForwarded(JSON.parse(decoder.decode(frame.body)))
    } catch {}
    if (!parsed) return
    forwarded.clear()
    for (const { port, local } of parsed.forwarded) forwarded.set(port, local)
  })
  // The computer's listeners end with the link.
  const unsubscribeDown = link.onDown(() => forwarded.clear())

  const sandboxPorts = (): SandboxPort[] =>
    ports.offered().map((p) => (forwarded.has(p.port) ? { ...p, local: forwarded.get(p.port)! } : p))

  return {
    link,
    mount,
    ports,
    streams,
    reverse,
    sandboxPorts,
    start: () => ports.start(),
    reason: () => link.unavailable(),
    status() {
      const linked = link.linked()
      const hello = link.hello()
      const reason = link.unavailable()
      const since = link.since()
      // The name the person gave the computer, from the API's answer; its hostname otherwise.
      const name = link.namedComputer()?.name || hello?.hostname
      const forwardedPorts = linked
        ? sandboxPorts()
            .filter((p) => p.local !== undefined)
            .map((p) => ({ port: p.port, local: p.local!, ...(p.name ? { name: p.name } : {}) }))
        : []
      return {
        linked,
        computer: hello ? { name: name ?? hello.hostname, os: hello.os, user: hello.user, home: hello.home } : null,
        allows:
          linked && hello
            ? { files: true, write: !hello.readOnly, clipboard: hello.clipboard, open: hello.open, notify: hello.notify }
            : { files: false, write: false, clipboard: false, open: false, notify: false },
        mount: mount.detail ? { state: mount.state, detail: mount.detail } : { state: mount.state },
        mapped: [...mount.mapped],
        unavailable: reason && isApiReason(reason.reason) ? { reason: reason.reason, message: reason.message } : null,
        since: since ? since.toISOString() : null,
        ports: forwardedPorts,
      }
    },
    stop() {
      unsubscribeFrame()
      unsubscribeDown()
      ports.stop()
      streams.stop()
      reverse?.stop()
      link.stop()
    },
  }
}
