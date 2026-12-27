/**
 * The workspace view: one read-only tree, laid out like the workspace
 * repository, of every file the session may read.
 *
 * WHY. A workspace's files live in two places. The session's config release
 * (`/opt/kortix/config/<release_id>`, the files of `/Config` the session may
 * read) and its Files folders (`/drives/project` is `/Project`, the
 * workspace's other files, and a folder shared with the agent at write is its
 * own mount). Code written for the repository (`scripts/` beside `skills/`, a
 * Bun script that reads `import.meta.dir/../..`) expects one tree. The
 * runtime keeps loading its skills and tools from the release alone: a file
 * in `/Project` never becomes config by appearing here.
 *
 * WHAT. An overlay mount at {@link WORKSPACE_VIEW_PATH}, read-only:
 *   1. the release on top (config always wins),
 *   2. a small map layer: the folders `memory` and `apps`, and whiteouts that
 *      hide `/Project`'s `Memory` and `Apps` and every config name the API
 *      lists (`hide`), so a file in `/Project` never shows at a config path,
 *   3. `/Project` (the mount whose folder is `/Project`).
 * Then bind mounts at their repository paths: `memory` (`/Project/Memory`),
 * `apps` (`/Project/Apps`), and every other mounted folder inside `/Project`,
 * read-write where its mount is. The view adds no file the box does not
 * already hold: every layer and bind is a mount or the release the box has.
 *
 * The plan is a pure function of the running release, the API's list of the
 * session's folders ({@link MountsFile}), and the folders mounted right now.
 * A folder the list names but the box no longer mounts (revoked, detached)
 * is left out, so the view never outlives a mount.
 */

import { DRIVE_MOUNTS_FILE as DEFAULT_DRIVE_MOUNTS_FILE, WORKSPACE_VIEW_DIR } from '@kortix/api-contract/sandbox-layout'
import { plainRelative, type MountsFile } from '@/lib/drive-mounts'

export { parseMountsFile, type DriveMountEntry, type MountsFile } from '@/lib/drive-mounts'

/** Where the view is mounted. */
export const WORKSPACE_VIEW_PATH = process.env.KORTIX_WORKSPACE_VIEW_PATH?.trim() || WORKSPACE_VIEW_DIR

/** The API writes the session's folders here, beside `/drives/README.md` (apps/api drives/service.ts `refreshDriveNotes`). */
export const DRIVE_MOUNTS_FILE = process.env.KORTIX_DRIVE_MOUNTS_FILE?.trim() || DEFAULT_DRIVE_MOUNTS_FILE

const PROJECT_FOLDER = '/Project'
/** `/Project`'s own names for the repository's `memory/` and `apps/<slug>/` (packages/shared `PROJECT_FOLDER_*_DIR`). */
const PROJECT_NAMES: Readonly<Record<string, string>> = { Memory: 'memory', Apps: 'apps' }

export interface ViewBind {
  source: string
  /** Relative to the view. */
  target: string
  readOnly: boolean
}

export interface ViewPlan {
  /** Overlay lower layers, top first: the release, the map layer, `/Project` when mounted. */
  release: string
  project: string | null
  map: { dirs: string[]; whiteouts: string[] }
  /** Parents before children. */
  binds: ViewBind[]
}

/** A path the overlay's option string carries as it is: no `:` or `,`, no space. */
function overlaySafe(path: string): boolean {
  return /^\/[A-Za-z0-9._/@+-]+$/.test(path) && !path.split('/').includes('..')
}

/**
 * Where a folder of the workspace's Files sits in the repository's layout:
 * `/Project/Memory/x` is `memory/x`, `/Project/Apps/x` is `apps/x`, every
 * other `/Project/x` is `x`, `/Project` itself is `''`. Null for a folder
 * outside `/Project` (a person's own folder, a space) and for a path that is
 * not plain.
 */
export function repositoryPathOf(folder: string): string | null {
  if (folder === PROJECT_FOLDER) return ''
  if (!folder.startsWith(`${PROJECT_FOLDER}/`)) return null
  const rest = folder.slice(PROJECT_FOLDER.length + 1)
  if (!plainRelative(rest)) return null
  const [first, ...tail] = rest.split('/')
  const mapped = PROJECT_NAMES[first!]
  return mapped ? [mapped, ...tail].join('/') : rest
}

/**
 * The view for a release and the session's folders, or null when there is
 * no release to show (the runtime reads `/workspace`) or the release path
 * cannot be an overlay layer.
 *
 * `live`: the mount points mounted right now. A listed folder that is not
 * mounted is left out: the box lost it, or never got it.
 */
export function planWorkspaceView(input: {
  release: string | null
  mounts: MountsFile | null
  live: ReadonlySet<string>
  /** Whether a path exists in the box: a config name `/Project` does not hold needs no whiteout. Default: every path exists. */
  exists?: (path: string) => boolean
}): ViewPlan | null {
  const { release } = input
  if (!release || !overlaySafe(release)) return null
  const mounted = (input.mounts?.mounts ?? []).filter((m) => input.live.has(m.mount_path))
  const projectMount = mounted.find((m) => m.folder === PROJECT_FOLDER) ?? null
  const project = projectMount && overlaySafe(projectMount.mount_path) ? projectMount.mount_path : null

  // `/Project`'s own `Memory` and `Apps` show as `memory` and `apps`; a config name shows the release alone.
  const renamed = new Set([...Object.keys(PROJECT_NAMES), ...Object.values(PROJECT_NAMES)])
  const hide = (input.mounts?.hide ?? []).filter((name) => plainRelative(name) && !renamed.has(name.split('/')[0]!))
  const underAny = (path: string, names: readonly string[]) => names.some((name) => path === name || path.startsWith(`${name}/`))

  const binds = new Map<string, ViewBind>()
  const bind = (next: ViewBind) => {
    const kept = binds.get(next.target)
    // One mount per path: a writable one wins over a read-only one.
    if (!kept || (kept.readOnly && !next.readOnly)) binds.set(next.target, next)
  }
  for (const m of mounted) {
    if (m === projectMount) continue
    const target = repositoryPathOf(m.folder)
    if (target && !underAny(target, hide)) bind({ source: m.mount_path, target, readOnly: m.read_only })
  }
  if (project) {
    for (const [name, target] of Object.entries(PROJECT_NAMES)) {
      if (!binds.has(target)) bind({ source: `${project}/${name}`, target, readOnly: true })
    }
  }
  const ordered = [...binds.values()].sort((a, b) => a.target.split('/').length - b.target.split('/').length || a.target.localeCompare(b.target))

  const shown = project ? hide.filter((name) => input.exists?.(`${project}/${name}`) ?? true) : []
  const whiteouts = project
    ? [...new Set([...Object.keys(PROJECT_NAMES), ...shown])].filter((name, _, all) => !all.some((other) => name.startsWith(`${other}/`))).sort()
    : []
  const prefixes = (path: string) => path.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
  // The map layer's folders: every bind's mount point, so a bind needs no other layer, and the folders of a nested whiteout.
  const dirs = [...new Set([...ordered.flatMap((b) => prefixes(b.target)), ...whiteouts.flatMap((name) => prefixes(name).slice(0, -1))])].sort()
  return { release, project, map: { dirs, whiteouts }, binds: ordered }
}
