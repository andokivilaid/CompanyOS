/**
 * Keeps `memory/` of the session tree on the Memory folder's mount. It reads
 * the API's list and the kernel's mount table every {@link POLL_MS}: a folder
 * the session loses leaves the tree within that time.
 */
import { lstat, mkdir, readdir, readFile, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SESSION_TREE_MEMORY_DIR } from '@kortix/shared/workspace-tree'
import { DRIVE_MOUNTS_FILE as DEFAULT_DRIVE_MOUNTS_FILE } from '@kortix/api-contract/sandbox-layout'
import { mountPointsUnder, parseMountsFile, runRootScript } from '@/lib/drive-mounts'
import { logger } from '@/lib/log/logger'
import { memoryBindScript, planMemoryBinds } from './memory'

/** The API writes the session's folders here (apps/api drives/service.ts `refreshDriveNotes`). */
const DRIVE_MOUNTS_FILE = process.env.KORTIX_DRIVE_MOUNTS_FILE?.trim() || DEFAULT_DRIVE_MOUNTS_FILE
const POLL_MS = 2_000
const RETRY_MS = 30_000
const text = (path: string) => readFile(path, 'utf8').catch(() => null)

/** Something other than empty folders is at `path`. An earlier box can leave the folders it mounted on. */
async function holdsFiles(path: string): Promise<boolean> {
  const entry = await lstat(path).catch(() => null)
  if (!entry?.isDirectory()) return entry !== null
  for (const name of await readdir(path)) if (await holdsFiles(join(path, name))) return true
  return false
}

/** Remove the empty folders at and below `path`; one that holds something stays. */
async function dropEmpty(path: string): Promise<void> {
  if (!(await lstat(path).catch(() => null))?.isDirectory()) return
  for (const name of await readdir(path)) await dropEmpty(join(path, name))
  await rmdir(path).catch(() => undefined)
}

export function startMemoryMount(dir: string): { stop(): void } {
  // Bind mounts are Linux's; a daemon on a laptop has none.
  if (process.platform !== 'linux') return { stop() {} }
  const top = join(dir, SESSION_TREE_MEMORY_DIR)
  let applied = ''
  let retryAt = 0
  let running = false

  const tick = async () => {
    if (running) return
    running = true
    try {
      const mountinfo = (await text('/proc/self/mountinfo')) ?? ''
      const drives = mountPointsUnder(mountinfo, '/drives')
      const here = mountPointsUnder(mountinfo, top)
      const binds = planMemoryBinds(parseMountsFile(await text(DRIVE_MOUNTS_FILE)), new Set(drives.keys()))
      // The mount ids: a source mounted again needs a new bind.
      const key = JSON.stringify([binds, [...drives].sort()])
      if (key === applied && here.size === binds.length) return
      if (key === applied && Date.now() < retryAt) return
      if (!binds.length && !here.size) {
        applied = key
        return
      }
      applied = key
      retryAt = Date.now() + RETRY_MS
      if (binds.length && !here.size) {
        // Files of the session's own at that name stay visible: no mount goes over them.
        if (await holdsFiles(top)) {
          logger.warn('[workspace-tree] memory/ holds files of the session; the Memory folder is not mounted there', { path: top })
          return
        }
        // A folder inside another bind is in that bind already.
        for (const { target } of binds) if (!binds.some((parent) => target.startsWith(`${parent.target}/`))) await mkdir(join(dir, target), { recursive: true })
      }
      const result = await runRootScript(memoryBindScript(dir, binds, here.keys()))
      if (!result.ok) logger.warn('[workspace-tree] memory/ is not mounted', { reason: result.reason })
      else logger.info(binds.length ? '[workspace-tree] memory/ mounted' : '[workspace-tree] memory/ taken down', { binds: binds.map((b) => b.target), ...(result.notes.length ? { notes: result.notes } : {}) })
      if (!binds.length && result.ok) await dropEmpty(top)
    } catch (err) {
      logger.warn('[workspace-tree] memory/ check failed', { err: String(err) })
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), POLL_MS)
  void tick()
  return { stop: () => clearInterval(timer) }
}
