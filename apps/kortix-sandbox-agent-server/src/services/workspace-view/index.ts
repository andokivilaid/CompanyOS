/**
 * The workspace view service (plan.ts says what the view is). It follows two
 * inputs and rebuilds the view when either moves:
 *   - the running config release (a convergence moves it),
 *   - the session's folders: the API's list (`/drives/.kortix-mounts.json`)
 *     and what `/proc/self/mountinfo` mounts under `/drives` right now.
 * It checks every {@link POLL_MS}: a folder the box loses leaves the view
 * within that time, and a new release or folder joins it.
 *
 * The overlay keeps what it once looked up in `/Project`: a name looked up
 * before the file existed stays missing, and a file made executable later is
 * still refused. A new turn mounts the view again ({@link refreshWorkspaceView}),
 * so each turn reads `/Project` as it is when the turn starts.
 *
 * Best effort: a box without overlay, sudo or a release runs on with no view,
 * and says so once in the log. The runtime never reads the view.
 */
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { logger } from '@/lib/log/logger'
import { applyViewScript, mountPointsUnder, viewScript } from './mount'
import { DRIVE_MOUNTS_FILE, parseMountsFile, planWorkspaceView, WORKSPACE_VIEW_PATH, type ViewPlan } from './plan'

export { WORKSPACE_VIEW_PATH } from './plan'

/** pi appends this file to the system prompt while the view is mounted (harness/pi/runtime.ts). */
export const WORKSPACE_VIEW_NOTE_PATH = process.env.KORTIX_WORKSPACE_VIEW_NOTE_PATH?.trim() || '/tmp/kortix/workspace-view.md'

const POLL_MS = 2_000
/** After a failed mount, the same inputs are tried again this much later. */
const RETRY_MS = 30_000
/** A turn mounts the view again only when the last mount is at least this old. */
const REFRESH_MIN_AGE_MS = 20_000
const DRIVES_ROOT = '/drives'

/** A folder path the note may quote: anything else could end its code span and read as instructions. */
const PLAIN_PATH = /^[A-Za-z0-9._@+/-]+$/

/** `paths` as code spans, the plain ones only; the rest are counted and left to `/drives/README.md`. */
function quoted(paths: readonly string[]): string {
  const plain = paths.filter((path) => PLAIN_PATH.test(path)).map((path) => `\`${path}/\``)
  const other = paths.length - plain.length
  return [...plain, ...(other ? [`${other} other folder${other === 1 ? '' : 's'} named in \`/drives/README.md\``] : [])].join(', ')
}

/** The note while `plan` is mounted. Folder names come from Files, so only plain ones are quoted. */
export function workspaceViewNote(plan: ViewPlan): string {
  const files = plan.project
    ? 'its other files (`memory/`, `apps/` and the rest of `/Project`)'
    : `the folders of \`/Project\` it mounts (${quoted(plan.binds.map((b) => b.target))})`
  const writable = plan.binds.filter((b) => !b.readOnly).map((b) => b.target)
  return [
    '## Workspace files',
    '',
    `\`${WORKSPACE_VIEW_PATH}\` holds the workspace's files this session may read, laid out like the workspace repository: its config (agents, skills, tools) and ${files}.`,
    `It is read-only${writable.length ? `, except the folders shared with this agent at write: ${quoted(writable)}` : ''}.`,
    "Run the workspace's scripts from there. Change config with `kortix config pull` and `kortix config push`.",
    '',
  ].join('\n')
}

async function readText(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch(() => null)
}

const noteListeners = new Set<() => void>()
let lastNote: string | null | undefined

/**
 * Calls `listener` after the note changed (written, changed or removed). The harness builds its
 * prompt once and keeps it, and the view mounts after it starts, so the harness re-reads it here.
 */
export function onWorkspaceViewNote(listener: () => void): () => void {
  noteListeners.add(listener)
  return () => void noteListeners.delete(listener)
}

async function writeNote(text: string | null): Promise<void> {
  if (text === null) {
    await rm(WORKSPACE_VIEW_NOTE_PATH, { force: true })
  } else {
    await mkdir(dirname(WORKSPACE_VIEW_NOTE_PATH), { recursive: true })
    // A fresh private directory, never a fixed name: another process in the box
    // cannot plant the temp file (or a link at it) first. rename() replaces the
    // note itself without following a link there.
    const dir = await mkdtemp(join(dirname(WORKSPACE_VIEW_NOTE_PATH), '.note-'))
    try {
      const tmp = join(dir, 'note.md')
      await writeFile(tmp, text, { flag: 'wx', mode: 0o644 })
      await rename(tmp, WORKSPACE_VIEW_NOTE_PATH)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  if (text === lastNote) return
  lastNote = text
  for (const listener of noteListeners) {
    try {
      listener()
    } catch (err) {
      logger.warn('[workspace-view] note listener failed', { err: String(err) })
    }
  }
}

/** The running view service's check, or null while none runs. */
let requestRefresh: (() => void) | null = null

/**
 * Mounts the view again, in the background, when it holds `/Project` or a
 * shared folder and its last mount is {@link REFRESH_MIN_AGE_MS} old or more.
 * The runtime calls it when it admits a prompt: the model answers before the
 * turn's first tool runs, and the remount (well under a second) is done by then.
 * A process that runs from the old view keeps it until it exits.
 */
export function refreshWorkspaceView(): void {
  requestRefresh?.()
}

export interface WorkspaceViewOptions {
  /** The running release's folder, or null while the runtime reads `/workspace`. */
  releaseDir: () => Promise<string | null>
}

export interface WorkspaceView {
  stop(): void
}

export function startWorkspaceView(options: WorkspaceViewOptions): WorkspaceView {
  // Overlay and bind mounts are Linux's; a daemon on a laptop (scripts/local.ts) has no view.
  if (process.platform !== 'linux') return { stop() {} }
  let applied: string | null = null
  let failedAt = 0
  let mountedAt = 0
  let refreshWanted = false
  let running = false
  let stopped = false

  const tick = async () => {
    if (running || stopped) return
    running = true
    try {
      const mountinfo = (await readText('/proc/self/mountinfo')) ?? ''
      const live = mountPointsUnder(mountinfo, DRIVES_ROOT)
      const base = {
        release: await options.releaseDir().catch(() => null),
        mounts: parseMountsFile(await readText(DRIVE_MOUNTS_FILE)),
        live: new Set(live.keys()),
      }
      // Which config names `/Project` holds, asked without blocking: `/Project` is a network mount, and a
      // synchronous call on a stalled one would stall the whole daemon. One check runs at a time (`running`).
      const draft = planWorkspaceView(base)
      const asked = draft?.project ? (base.mounts?.hide ?? []).map((name) => `${draft.project}/${name}`) : []
      const found = await Promise.all(asked.map((path) => lstat(path).then(() => path, () => null)))
      const present = new Set(found.filter((path) => path !== null))
      const plan = asked.length ? planWorkspaceView({ ...base, exists: (path) => present.has(path) }) : draft
      // A view someone took down is mounted again.
      const mounted = mountPointsUnder(mountinfo, WORKSPACE_VIEW_PATH).has(WORKSPACE_VIEW_PATH)
      const key = JSON.stringify({ plan, live: [...live].sort() })
      // A turn asked for a fresh view of the folders it holds (refreshWorkspaceView).
      const refresh = refreshWanted && mounted && plan !== null && (!!plan.project || plan.binds.length > 0) && Date.now() - mountedAt >= REFRESH_MIN_AGE_MS
      refreshWanted = false
      if (key === applied && mounted === (plan !== null) && !refresh) return
      if (key === applied && Date.now() - failedAt < RETRY_MS) return
      if (!plan && !mounted && !existsSync(WORKSPACE_VIEW_NOTE_PATH)) {
        applied = key
        return
      }
      const result = await applyViewScript(viewScript(WORKSPACE_VIEW_PATH, plan))
      applied = key
      if (!result.ok) {
        failedAt = Date.now()
        await writeNote(null).catch(() => undefined)
        logger.warn('[workspace-view] not mounted', { reason: result.reason })
        return
      }
      failedAt = 0
      mountedAt = Date.now()
      // The view of a release alone adds nothing the config notice does not already say.
      await writeNote(plan && (plan.project || plan.binds.length) ? workspaceViewNote(plan) : null)
      logger.info(plan ? (refresh ? '[workspace-view] mounted again for a new turn' : '[workspace-view] mounted') : '[workspace-view] taken down', {
        path: WORKSPACE_VIEW_PATH,
        ...(plan ? { release: plan.release, project: plan.project, binds: plan.binds.map((b) => `${b.target}${b.readOnly ? '' : ' (rw)'}`) } : {}),
        ...(result.notes.length ? { notes: result.notes } : {}),
      })
    } catch (err) {
      logger.warn('[workspace-view] check failed', { err: String(err) })
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => void tick(), POLL_MS)
  void tick()
  const refresh = () => {
    refreshWanted = true
    void tick()
  }
  requestRefresh = refresh
  return {
    stop() {
      stopped = true
      clearInterval(timer)
      if (requestRefresh === refresh) requestRefresh = null
    },
  }
}
