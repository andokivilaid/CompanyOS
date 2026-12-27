/**
 * The session's Files folders in the box: the API's list of them, what is
 * mounted right now, and running a mount script. The workspace view
 * (services/workspace-view) and the session tree's Memory folder
 * (services/workspace-tree) read them.
 */

/** One folder the session mounts, as the API lists it (`DriveMountsFileEntry` of `@kortix/api-contract/sandbox-layout`). */
export interface DriveMountEntry {
  mount_path: string
  folder: string
  read_only: boolean
}

/** The API's list (`DriveMountsFileBody`). */
export interface MountsFile {
  version: 1
  mounts: DriveMountEntry[]
  hide: string[]
}

/** A plain relative path: no empty, `.` or `..` segment, no control character. */
export function plainRelative(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/')) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return false
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/** The {@link MountsFile} in `text`, or null when it is not one. */
export function parseMountsFile(text: string | null): MountsFile | null {
  if (!text) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const file = raw as Partial<MountsFile> | null
  if (!file || file.version !== 1 || !Array.isArray(file.mounts)) return null
  const mounts = file.mounts.filter(
    (m): m is DriveMountEntry =>
      !!m && typeof m.mount_path === 'string' && m.mount_path.startsWith('/') && typeof m.folder === 'string' && typeof m.read_only === 'boolean',
  )
  const hide = Array.isArray(file.hide) ? file.hide.filter((name): name is string => typeof name === 'string') : []
  return { version: 1, mounts, hide }
}

/** `value` as one word of a shell script. */
export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

const rootPrefix = () => (process.getuid?.() === 0 ? [] : ['sudo', '-n'])
const SCRIPT_TIMEOUT_MS = 30_000

/** Run a script as root (the daemon's user has passwordless sudo in the box). Answers what it printed or why it failed. */
export async function runRootScript(script: string): Promise<{ ok: true; notes: string[] } | { ok: false; reason: string }> {
  const proc = Bun.spawn([...rootPrefix(), 'bash', '-c', script], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill(), SCRIPT_TIMEOUT_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    const notes = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    if (proc.signalCode) return { ok: false, reason: `timed out after ${SCRIPT_TIMEOUT_MS / 1000} s` }
    if (code !== 0) return { ok: false, reason: `exit ${code}: ${stderr.trim().split('\n').at(-1) ?? ''}` }
    return { ok: true, notes }
  } finally {
    clearTimeout(timer)
  }
}

/** How the kernel writes a mount point in `/proc/self/mountinfo`: `\NNN` is one octal byte. */
function unescapeMountPoint(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
}

/** Mount points under `root` and their mount ids, from a `mountinfo` table. */
export function mountPointsUnder(mountinfo: string, root: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const line of mountinfo.split('\n')) {
    const fields = line.split(' ')
    if (fields.length < 5) continue
    const point = unescapeMountPoint(fields[4]!)
    if (point === root || point.startsWith(`${root}/`)) found.set(point, fields[0]!)
  }
  return found
}
