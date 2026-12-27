/**
 * `kortixd local port <n>`: the computer's `localhost:<n>` inside the
 * sandbox. The daemon listens on `127.0.0.1` (and `::1`) at the same number
 * when it is free and at least 1024, else at any free port; each connection
 * is a stream to the computer (`streams.ts`). Connections while no computer
 * is linked are refused at once (and ask for a link).
 *
 * The list is kept in `<runtime state>/computer-ports.json` and bound again
 * at daemon start.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { dirname, join } from 'node:path'
import { COMPUTER_PORT_MIN } from '@kortix/api-contract/computer-link'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'
import { logger } from '@/lib/log/logger'
import type { ComputerLink } from './link'
import type { StreamMux } from './streams'

export interface ReversePort {
  /** The port on the computer's localhost. */
  port: number
  /** Where it listens in the sandbox. */
  bound: number
}

export interface ReversePorts {
  add(port: number): Promise<ReversePort>
  remove(port: number): Promise<boolean>
  list(): ReversePort[]
  /** The sandbox ports these listeners hold, which are never offered back to the computer. */
  boundPorts(): number[]
  /** Bind every port the state file names. */
  restore(): Promise<void>
  stop(): void
}

export function reversePortsFile(env: Record<string, string | undefined> = process.env): string {
  return join(resolveKortixRuntimeStateDirectory(env), 'computer-ports.json')
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', onError)
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : port)
    })
  })
}

export function createReversePorts(link: ComputerLink, mux: StreamMux): ReversePorts {
  const active = new Map<number, { bound: number; servers: Server[] }>()

  function save(): void {
    const path = reversePortsFile()
    try {
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ ports: [...active.keys()].sort((a, b) => a - b) })}\n`, { mode: 0o600 })
      renameSync(tmp, path)
    } catch (err) {
      logger.warn('[computer-link] reverse ports not saved', { err: (err as Error).message })
    }
  }

  function server(port: number): Server {
    return createServer({ allowHalfOpen: true }, (socket) => {
      if (!mux.openToComputer(socket, port)) void link.ready(0)
    })
  }

  async function bind(port: number): Promise<ReversePort> {
    const existing = active.get(port)
    if (existing) return { port, bound: existing.bound }
    const v4 = server(port)
    let bound: number
    try {
      bound = port >= COMPUTER_PORT_MIN ? await listen(v4, port, '127.0.0.1') : await listen(v4, 0, '127.0.0.1')
    } catch {
      bound = await listen(v4, 0, '127.0.0.1')
    }
    const servers = [v4]
    const v6 = server(port)
    try {
      await listen(v6, bound, '::1')
      servers.push(v6)
    } catch {
      v6.close()
    }
    active.set(port, { bound, servers })
    return { port, bound }
  }

  return {
    async add(port) {
      const result = await bind(port)
      save()
      return result
    },
    async remove(port) {
      const entry = active.get(port)
      if (!entry) return false
      for (const s of entry.servers) s.close()
      active.delete(port)
      save()
      return true
    },
    list: () => [...active].map(([port, { bound }]) => ({ port, bound })).sort((a, b) => a.port - b.port),
    boundPorts: () => [...active.values()].map((entry) => entry.bound),
    async restore() {
      let saved: unknown
      try {
        saved = JSON.parse(readFileSync(reversePortsFile(), 'utf8'))
      } catch {
        return
      }
      const ports = Array.isArray((saved as { ports?: unknown })?.ports) ? ((saved as { ports: unknown[] }).ports as unknown[]) : []
      for (const port of ports) {
        if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) continue
        try {
          await bind(port as number)
        } catch (err) {
          logger.warn('[computer-link] reverse port not bound', { port, err: (err as Error).message })
        }
      }
    },
    stop() {
      for (const entry of active.values()) for (const s of entry.servers) s.close()
      active.clear()
    },
  }
}
