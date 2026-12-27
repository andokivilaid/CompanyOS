/**
 * `memory/` of the session tree: the workspace's Memory folder of Files,
 * bound from its mount under `/drives`. It is no part of the tree's files: a
 * write there is a write to Files, and `kortix config push` leaves it out.
 */
import { SESSION_TREE_MEMORY_DIR } from '@kortix/shared/workspace-tree'
import { plainRelative, shellQuote, type MountsFile } from '@/lib/drive-mounts'

export interface MemoryBind {
  source: string
  /** Relative to the tree. */
  target: string
  readOnly: boolean
}

/** `/Memory`, or `/Project/Memory` in a workspace whose Memory folder has not moved yet. */
const MEMORY_FOLDERS = ['/Memory', '/Project/Memory']

/**
 * What to bind, parents before children. A listed folder that is not in
 * `live` (the mount points of now) is left out: the session lost it.
 */
export function planMemoryBinds(mounts: MountsFile | null, live: ReadonlySet<string>): MemoryBind[] {
  const mounted = (mounts?.mounts ?? []).filter((m) => live.has(m.mount_path))
  for (const root of MEMORY_FOLDERS) {
    const binds = mounted.flatMap((m): MemoryBind[] => {
      const rest = m.folder === root ? '' : m.folder.startsWith(`${root}/`) ? m.folder.slice(root.length + 1) : null
      if (rest === null || (rest && !plainRelative(rest))) return []
      return [{ source: m.mount_path, target: rest ? `${SESSION_TREE_MEMORY_DIR}/${rest}` : SESSION_TREE_MEMORY_DIR, readOnly: m.read_only }]
    })
    if (binds.length) return binds.sort((a, b) => a.target.split('/').length - b.target.split('/').length || a.target.localeCompare(b.target))
  }
  const project = mounted.find((m) => m.folder === '/Project')
  return project ? [{ source: `${project.mount_path}/Memory`, target: SESSION_TREE_MEMORY_DIR, readOnly: project.read_only }] : []
}

/**
 * Replaces the binds of now (`mounted`: every mount point at or below
 * `<dir>/memory`) with `binds`; prints each one it could not make. The daemon
 * made the top folder.
 */
export function memoryBindScript(dir: string, binds: readonly MemoryBind[], mounted: Iterable<string>): string {
  return [
    'set -u',
    // Children first, and lazy: a process that works in a folder keeps it until it leaves.
    ...[...mounted].sort((a, b) => b.length - a.length).map((point) => `umount -l ${shellQuote(point)} || exit 10`),
    ...binds.map(({ source, target, readOnly }) => {
      const [from, to] = [shellQuote(source), shellQuote(`${dir}/${target}`)]
      const ro = readOnly ? ` && mount -o remount,bind,ro ${to}` : ''
      return `if [ -d ${from} ] && [ -d ${to} ] && [ ! -L ${to} ]; then mount --bind ${from} ${to}${ro} || echo ${shellQuote(`skipped ${target}: the bind failed`)}; else echo ${shellQuote(`skipped ${target}: no folder there`)}; fi`
    }),
  ].join('\n')
}
