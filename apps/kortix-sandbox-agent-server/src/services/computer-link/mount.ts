/**
 * `/computer`: the person's computer as a FUSE mount in the sandbox, and the
 * computer's own paths (`/Users`, `/var/folders`, a Linux home) as symlinks
 * into it, so a path copied from the computer works here as it is.
 *
 * The daemon opens `/dev/fuse` and serves it as its own user (`fuse/server.ts`).
 * Mounting and the symlinks need root: a short Python helper run through
 * `sudo -n` does those (`fuse/root-helper.ts`). Without `/dev/fuse`, sudo or
 * python3 the mount fails with one logged line and the daemon runs on.
 */
import { closeSync, constants, existsSync, openSync, read, writeSync } from 'node:fs'
import { lstat, readlink } from 'node:fs/promises'
import { posix } from 'node:path'
import { COMPUTER_MOUNT } from '@kortix/api-contract/computer-link'
import { logger } from '@/lib/log/logger'
import type { ComputerFs } from './computer-fs'
import { ROOT_HELPER } from './fuse/root-helper'
import { serveFuse } from './fuse/server'

export interface ComputerMount {
  readonly mountPoint: string
  /** Unmounts and stops serving. The symlinks stay: they dangle harmlessly until the next mount. */
  stop(): Promise<void>
}

const PYTHON = '/usr/bin/python3'
const HELPER_TIMEOUT_MS = 5_000
/** A Mac's paths, mapped before the first hello so a pasted path resolves while the link comes up. */
const MAC_PATHS = ['/Users', '/var/folders', '/private/var/folders']
/** The sandbox's own trees: a computer path there is never mapped. */
const SANDBOX_ROOTS = ['/proc', '/sys', '/dev', '/run', '/etc', '/usr', '/bin', '/sbin', '/boot', '/root', '/workspace']

const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
const rootPrefix = () => (process.getuid?.() === 0 ? [] : ['sudo', '-n'])
const lastLine = (text: string) => text.trim().split('\n').at(-1)?.trim() ?? ''

async function runHelper(prefix: string[], args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([...prefix, PYTHON, '-I', '-c', ROOT_HELPER, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill(), HELPER_TIMEOUT_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    return { code: proc.signalCode ? -1 : code, stdout, stderr: proc.signalCode ? `timed out after ${HELPER_TIMEOUT_MS / 1000} s` : stderr }
  } finally {
    clearTimeout(timer)
  }
}

export async function mountComputer(
  fs: ComputerFs,
  opts: { mountPoint: string; uid: number; gid: number; sudo?: string[] },
): Promise<ComputerMount | { failed: string }> {
  const { mountPoint } = opts
  const prefix = opts.sudo ?? rootPrefix()
  const failed = (why: string) => {
    logger.warn(`[computer] ${mountPoint} is not mounted: ${why}`)
    return { failed: why }
  }
  if (!existsSync(PYTHON)) return failed(`${PYTHON} is missing`)
  if (prefix[0] && !Bun.which(prefix[0])) return failed(`${prefix[0]} is missing`)

  // Open, then read the error: a separate existence check would race the open.
  let fd: number
  try {
    fd = openSync('/dev/fuse', constants.O_RDWR)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return failed('this sandbox has no /dev/fuse')
    return failed(`open /dev/fuse: ${(err as Error).message}`)
  }
  const helper = await runHelper(prefix, ['mount', String(process.pid), String(fd), mountPoint, String(opts.uid), String(opts.gid)])
  if (helper.code !== 0) {
    closeSync(fd)
    return failed(lastLine(helper.stderr) || `the root helper exited ${helper.code}`)
  }

  const server = serveFuse(
    fs,
    {
      // A blocking read on the thread pool: the event loop serves requests meanwhile.
      read: (buffer) => new Promise((resolve, reject) => read(fd, buffer, 0, buffer.byteLength, null, (err, n) => (err ? reject(err) : resolve(n)))),
      write: (bytes) => void writeSync(fd, bytes),
    },
    { uid: opts.uid, gid: opts.gid, mountPoint },
  )
  logger.info(`[computer] mounted the computer at ${mountPoint}`)

  // The computer's paths point at the canonical mount only: a mount elsewhere leaves the sandbox's paths alone.
  let unsubscribe = () => {}
  if (mountPoint === COMPUTER_MOUNT) {
    void mapAndLog(prefix, MAC_PATHS, mountPoint)
    unsubscribe = fs.onHello((hello) => void mapAndLog(prefix, hello.mapPaths, mountPoint))
  }

  let stopping: Promise<void> | null = null
  return {
    mountPoint,
    stop: () =>
      (stopping ??= (async () => {
        unsubscribe()
        const unmounted = await runHelper(prefix, ['umount', mountPoint])
        if (unmounted.code !== 0) logger.warn(`[computer] unmounting ${mountPoint} failed: ${lastLine(unmounted.stderr)}`)
        server.stop()
        // The aborted connection ends the pending read; a mount kept alive elsewhere may not.
        await Promise.race([server.done, Bun.sleep(2_000)])
        closeSync(fd)
      })()),
  }
}

async function mapAndLog(prefix: string[], mapPaths: string[], mountPoint: string) {
  // Each relink maps again: only a new link or a skipped path is news.
  const { created, skipped } = await mapWith(prefix, mapPaths, mountPoint)
  if (created.length) logger.info(`[computer] computer paths now point into ${mountPoint}: ${created.join(', ')}`)
  for (const { path, reason } of skipped) logger.info(`[computer] not mapping ${path}: ${reason}`)
}

/**
 * Makes each of the computer's `mapPaths` a symlink to `<mountPoint><path>`,
 * only where the sandbox has nothing at that path. Never replaces or removes
 * anything. Idempotent: a link that already points there counts as mapped.
 */
export async function mapComputerPaths(mapPaths: string[], mountPoint: string): Promise<{ mapped: string[]; skipped: Array<{ path: string; reason: string }> }> {
  const { mapped, skipped } = await mapWith(rootPrefix(), mapPaths, mountPoint)
  return { mapped, skipped }
}

type Plan = { path: string; mapped?: true; create?: true; created?: true; reason?: string }

async function mapWith(prefix: string[], mapPaths: string[], mountPoint: string) {
  const plans: Plan[] = []
  for (const path of mapPaths) plans.push({ path, ...(await plan(path, mountPoint)) })

  const create = plans.filter((p) => p.create)
  if (create.length) {
    const helper = await runHelper(prefix, ['link', ...create.flatMap((p) => [`${mountPoint}${p.path}`, p.path])])
    const results = new Map<string, { result: string; reason?: string }>()
    for (const line of helper.stdout.split('\n').filter(Boolean)) {
      try {
        const parsed = JSON.parse(line) as { path: string; result: string; reason?: string }
        results.set(parsed.path, parsed)
      } catch {
        // Not a result line.
      }
    }
    for (const p of create) {
      delete p.create
      const result = results.get(p.path)
      if (result?.result === 'linked') p.mapped = p.created = true
      else if (result?.result !== 'exists') p.reason = result?.reason ?? (lastLine(helper.stderr) || 'the root helper failed')
      // Something appeared there since the check: mapped only if it is our link.
      else if ((await plan(p.path, mountPoint)).mapped) p.mapped = true
      else p.reason = 'exists in the sandbox'
    }
  }
  return {
    mapped: plans.filter((p) => p.mapped).map((p) => p.path),
    created: plans.filter((p) => p.created).map((p) => p.path),
    skipped: plans.filter((p) => !p.mapped).map((p) => ({ path: p.path, reason: p.reason ?? 'not mapped' })),
  }
}

/** What to do with one path: already mapped, create a link, or skip it and why. */
async function plan(path: string, mountPoint: string): Promise<Omit<Plan, 'path'>> {
  if (!path.startsWith('/')) return { reason: 'not an absolute path' }
  if (path === '/' || posix.normalize(path) !== path || path.endsWith('/')) return { reason: 'not a normalized path' }
  if (SANDBOX_ROOTS.some((root) => under(path, root)) || /^\/lib[^/]*(\/|$)/.test(path)) return { reason: "one of the sandbox's system folders" }
  const homes = ['/home/kortix', process.env.HOME].filter((home): home is string => !!home && home !== '/')
  if (homes.some((home) => under(path, home))) return { reason: "the sandbox user's home" }
  if (under(path, mountPoint)) return { reason: 'inside the mount' }

  // Every ancestor must be a real folder or missing: a symlink means that tree is already someone's.
  const parts = path.split('/').slice(1)
  for (let i = 1; i < parts.length; i++) {
    const ancestor = `/${parts.slice(0, i).join('/')}`
    const st = await lstat(ancestor).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : err))
    if (st === null) return { create: true }
    if (st instanceof Error) return { reason: `${ancestor}: ${st.code ?? st.message}` }
    if (st.isSymbolicLink()) return { reason: `${ancestor} is a symlink in the sandbox` }
    if (!st.isDirectory()) return { reason: `${ancestor} is not a folder in the sandbox` }
  }
  const st = await lstat(path).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : err))
  if (st === null) return { create: true }
  if (st instanceof Error) return { reason: st.code ?? st.message }
  if (st.isSymbolicLink() && (await readlink(path).catch(() => null)) === `${mountPoint}${path}`) return { mapped: true }
  return { reason: 'exists in the sandbox' }
}
