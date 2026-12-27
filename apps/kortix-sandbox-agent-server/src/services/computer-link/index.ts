/**
 * The computer link at daemon start: mount `/computer` over the link, map the
 * macOS paths, write the person-terminal shims and serve `kortixd local`.
 *
 * The mount comes up at start, not at the first link: `/Users/...` must
 * resolve before any computer is linked, so that the first access asks for
 * the link. Each hello maps the computer's own paths (`hello.mapPaths`).
 */
import { COMPUTER_MOUNT } from '@kortix/api-contract/computer-link'
import type { Server } from 'node:net'
import { logger } from '@/lib/log/logger'
import { serveLocalSocket } from './local-socket'
import { mapComputerPaths, mountComputer, type ComputerMount } from './mount'
import type { ComputerLinkService } from './service'
import { writeShims, ensureKortixdCommand } from './shims'

/** The paths a Mac computer shows, mapped before any link so that an access asks for one. */
export const MACOS_MAP_PATHS = ['/Users', '/var/folders', '/private/var/folders']

export interface StartedComputerLink {
  /** Settles when the mount, the shims and the socket each succeeded or failed once. */
  started: Promise<void>
  stop(): Promise<void>
}

export function startComputerLink(service: ComputerLinkService): StartedComputerLink {
  let mounted: ComputerMount | null = null
  let socket: Server | null = null

  async function map(paths: string[]): Promise<void> {
    if (service.mount.state !== 'mounted') return
    try {
      const { mapped, skipped } = await mapComputerPaths(paths, COMPUTER_MOUNT)
      for (const path of mapped) if (!service.mount.mapped.includes(path)) service.mount.mapped.push(path)
      if (skipped.length > 0) logger.info('[computer-link] paths not mapped', { skipped })
    } catch (err) {
      logger.warn('[computer-link] mapping paths failed', { err: (err as Error).message })
    }
  }

  const mount = (async () => {
    try {
      const result = await mountComputer(service.link, { mountPoint: COMPUTER_MOUNT, uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 })
      if ('failed' in result) {
        // mountComputer logged why, once.
        service.mount.state = 'failed'
        service.mount.detail = result.failed
        return
      }
      mounted = result
      service.mount.state = 'mounted'
      delete service.mount.detail
      logger.info('[computer-link] /computer mounted')
    } catch (err) {
      service.mount.state = 'failed'
      service.mount.detail = (err as Error).message
      logger.warn('[computer-link] /computer not mounted', { reason: service.mount.detail })
    }
  })()

  // The first hello waits for the start mount; every hello maps its paths.
  const unsubscribe = service.link.onHello((hello) => {
    void mount.then(() => map(hello.mapPaths))
  })

  const shims = (async () => {
    try {
      writeShims()
    } catch (err) {
      logger.warn('[computer-link] terminal shims not written', { err: (err as Error).message })
    }
    try {
      ensureKortixdCommand()
    } catch (err) {
      logger.warn('[computer-link] kortixd command not linked', { err: (err as Error).message })
    }
  })()

  const local = serveLocalSocket(service).then(
    (server) => {
      socket = server
    },
    (err: Error) => logger.warn('[computer-link] local socket not served', { err: err.message }),
  )

  // `kortixd local port` listeners from before this start.
  const reverse = service.reverse.restore().catch((err: Error) => logger.warn('[computer-link] reverse ports not restored', { err: err.message }))

  const started = Promise.all([mount.then(() => map(MACOS_MAP_PATHS)), shims, local, reverse]).then(() => {})

  return {
    started,
    async stop() {
      unsubscribe()
      service.stop()
      socket?.close()
      socket = null
      await started.catch(() => {})
      await mounted?.stop().catch((err: Error) => logger.warn('[computer-link] unmount failed', { err: err.message }))
      mounted = null
    },
  }
}
