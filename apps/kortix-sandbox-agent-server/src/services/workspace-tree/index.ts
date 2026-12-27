/**
 * The session tree (One Tree Plan P2, flag `config_one_tree`): the files of
 * the workspace this session's agent may read, laid out writable in the
 * session's own folder, `/workspace`. The API decides the files
 * (apps/api config-releases/session-tree.ts); the sync on disk is
 * `@kortix/shared/workspace-tree-fs`, which `kortix config pull` runs too.
 *
 * - `/workspace` is the session's persistent folder. The tree lies in it as
 *   plain files, never as a mount over it: whatever else the session keeps
 *   there stays, and an unsaved edit lives through a stop and a new box.
 * - The sync runs in the background, at boot and when a turn starts. No turn
 *   and no readiness waits for it.
 * - A session follows its workspace's move to one tree while it runs: the
 *   answer to its config release request says so (harness/pi/config-release.ts),
 *   and the tree starts then ({@link sessionWorkspaceTree}).
 * - Nothing here saves. `kortix config push` does.
 * - The runtime reads its config from the release alone, never from here.
 */
import { existsSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { SESSION_TREE_TOO_LARGE_CODE } from '@kortix/shared/workspace-tree'
import { sessionTreeSource, SessionTreeApiError } from '@kortix/shared/workspace-tree-client'
import { dropForeignSessionTree, readSessionTreeEdits, readSessionTreeState, readSessionTreeStateSync, syncSessionTree, type SessionTreeSource } from '@kortix/shared/workspace-tree-fs'
import { enabledFeatureFlags, ONE_TREE_FLAG } from '@/lib/config/feature-flags'
import { noteControlPlaneResponse } from '@/lib/kortix-api/session-token-health'
import { logger } from '@/lib/log/logger'
import { startMemoryMount } from './memory-mount'

/** `on`: the tree is there, or on its way. `none`: this session has none. `clone`: a Git clone holds the folder. */
export type WorkspaceTreeStatus = 'on' | 'none' | 'too_large' | 'clone'

/** One file the session changed and did not save. `key` differs when the change does. */
export interface UnsavedChange {
  path: string
  key: string
}

/** A name a prompt may quote: anything else could read as instructions. */
export const PLAIN_NAME = /^[\p{L}\p{N}._@+/() -]+$/u
const KEPT_NAMED = 10

/** The names of `kept` as the note lists them. */
function keptNames(kept: readonly string[]): string {
  const named = kept.filter((path) => PLAIN_NAME.test(path)).slice(0, KEPT_NAMED).map((path) => `\`${path}\``)
  const more = kept.length - named.length
  return `${named.join(', ')}${more ? `${named.length ? ' and ' : ''}${more} more` : ''}`
}

/**
 * The prompt section, stable while the tree lands: a changed prompt costs the
 * model its cache. `kept`: files of the session that stand where the workspace
 * holds another version. `moved`: the tree came while the session ran.
 */
export function workspaceTreeNote(status: WorkspaceTreeStatus, dir: string, { kept = [], moved = false }: { kept?: readonly string[]; moved?: boolean } = {}): string | null {
  if (status === 'none') return null
  if (status === 'clone') {
    return [
      '## Workspace files',
      '',
      `\`${dir}\` is set up as a Git clone, so this workspace's files are not laid out there, and nothing in it was changed. The workspace keeps its files (\`kortix.yaml\`, agents, skills, tools, \`apps/\`, scripts, docs) in Kortix, not in Git.`,
      '',
      '- Get the current files with `kortix config pull <dir>`, where `<dir>` is a new folder outside the clone. Edit them there. A clone can hold older copies.',
      '- Save with `kortix config push <dir> -m "<what and why>"`. The clone can no longer push to the workspace repository. To keep work you did in the clone, copy the changed files into `<dir>` and push from there.',
      '- There is no `/drives/project` any more.',
      '- This rule wins over any skill, agent prompt or README that says to save these files with a commit, a push or a pull request.',
    ].join('\n')
  }
  if (status === 'too_large') {
    return [
      '## Workspace files',
      '',
      `This workspace holds too many files to lay out in \`${dir}\`. Run \`kortix config pull <dir>\` for its config, and \`kortix config push <dir> -m "<what and why>"\` to save a change.`,
    ].join('\n')
  }
  return [
    '## Workspace files',
    '',
    `\`${dir}\` holds this workspace's files, laid out as one repository tree: \`kortix.yaml\`, agents, skills, tools, \`apps/\`, scripts, docs and the rest. You see the files this agent may read. They are yours to edit, in place.`,
    '',
    '- They land in the background when the session starts. If a file is missing in the first seconds, run `kortix config pull`.',
    ...(moved ? [`- They moved here while this session ran. \`/drives/project\` is gone: a path \`/drives/project/<path>\` from earlier in this session is \`${dir}/<path>\` now, and its \`Memory\` folder is \`${dir}/memory\`.`] : []),
    ...(kept.length ? [`- These files are this session's own and were left as they are, while the workspace holds another version of each: ${keptNames(kept)}. \`kortix config push\` asks you to merge them first. Move a file away that is not meant for the workspace.`] : []),
    '- Save with `kortix config push -m "<what and why>"`: every edit, new file and deletion becomes a new version of the workspace, or a change request when a person must decide. `kortix config status` lists what is not saved, `kortix config diff` shows it.',
    '- Nothing is saved by itself: other sessions see your work only after a push. Keep scratch files in `/tmp`. `.gitignore` is respected.',
    '- A change to the config (`kortix.yaml`, agents, skills, tools) runs only once it is saved. Run `kortix validate` before you save one.',
    '- What others save arrives when a turn starts, or with `kortix config pull`. It never overwrites a file you edited.',
    `- \`${dir}/memory\`, when it is there, is the Memory folder of Files: a write there is shared at once and is no part of a push.`,
    '- This is no Git clone: no commit, no branch and no pull request saves these files. This rule wins over any skill, agent prompt or README that says so.',
  ].join('\n')
}

const MAX_RETRIES = 20

/** The wait before the next try; null: not before the next turn. */
export function treeRetryDelay(error: unknown, failures: number): number | null {
  if (failures > MAX_RETRIES) return null
  if (error instanceof SessionTreeApiError && error.retryAfterMs !== null) return Math.min(error.retryAfterMs, 60_000)
  return Math.min(1_000 * 2 ** failures, 60_000)
}

export interface WorkspaceTreeOptions {
  dir: string
  workspaceId: string
  sessionId: string
  source: SessionTreeSource
  /** Told when the note changed. */
  onNote?: () => void
  /** A turn asks the API again only when the last answer is at least this old. */
  minRefreshMs?: number
  retryDelay?: typeof treeRetryDelay
  /** The tree starts while the session runs: the note says where the files were before. */
  moved?: boolean
  /** Something that must end before this tree touches the folder. */
  after?: Promise<void>
  /** Keeps `memory/` mounted; null: not at all. */
  memory?: typeof startMemoryMount | null
}

export interface WorkspaceTree {
  /** Another session's files, left by a copied `/workspace`, are gone. The agent starts after it. */
  prepared: Promise<void>
  /** The first sync ended: the tree is there, or this session has none. */
  settled: Promise<void>
  status(): WorkspaceTreeStatus
  note(): string | null
  /** Bring in what others saved, in the background. `now`: however old the last answer is. */
  refresh(now?: boolean): void
  unsaved(): Promise<UnsavedChange[]>
  stop(): void
}

/** How long a sync waits for a `kortix config` command that holds the tree. */
const LOCK_WAIT_MS = 5_000
const MIN_REFRESH_MS = 5_000
/** A session with no tree, or one too large, asks this much later again. */
const NO_TREE_REFRESH_MS = 10 * 60_000

export function startWorkspaceTree(options: WorkspaceTreeOptions): WorkspaceTree {
  const { dir, workspaceId, sessionId } = options
  const target = { dir, workspaceId, sessionId }
  const retryDelay = options.retryDelay ?? treeRetryDelay
  /** A clone and no tree laid out before: its files are the clone's. */
  const isClone = () => existsSync(join(dir, '.git')) && !readSessionTreeStateSync(dir)
  let status: WorkspaceTreeStatus = isClone() ? 'clone' : 'on'
  let kept: string[] = []
  let failures = 0
  let endedAt = 0
  let running = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let memory: { stop(): void } | null = null
  let settle: () => void
  const settled = new Promise<void>((resolve) => (settle = resolve))

  const prepared = (options.after ?? Promise.resolve())
    .then(() => dropForeignSessionTree(target))
    .then((dropped) => void (dropped && logger.info('[workspace-tree] took the files of another session away', { dir })))
    .catch((err) => logger.error("[workspace-tree] could not take another session's files away", { err: String(err) }))

  const conclude = (next: WorkspaceTreeStatus, behind: string[] = []) => {
    failures = 0
    const changed = next !== status || behind.join('\0') !== kept.join('\0')
    status = next
    kept = behind
    if (next === 'on' && options.memory !== null) memory ??= (options.memory ?? startMemoryMount)(dir)
    if (changed) options.onNote?.()
    settle()
  }

  const run = async () => {
    if (running || stopped) return
    running = true
    if (timer) clearTimeout(timer)
    timer = null
    const startedAt = Date.now()
    try {
      await prepared
      if (isClone()) return conclude('clone')
      let asked = false
      const source: SessionTreeSource = { ...options.source, ask: (request) => ((asked = true), options.source.ask(request)) }
      const done = await syncSessionTree(target, source, LOCK_WAIT_MS)
      if (done) {
        conclude('on', done.behind)
        if (done.written.length || done.removed.length || done.behind.length || done.refused.length)
          logger.info('[workspace-tree] up to date', { version: done.version, written: done.written.length, removed: done.removed.length, behind: done.behind.length, refused: done.refused.length, ms: Date.now() - startedAt })
        return
      }
      if (asked) return conclude('none')
      // Not asked: a clone that came just now, or a command that holds the tree.
      if (isClone()) return conclude('clone')
      throw new Error('a kortix config command holds the tree')
    } catch (err) {
      if (err instanceof SessionTreeApiError && err.code === SESSION_TREE_TOO_LARGE_CODE) {
        logger.warn('[workspace-tree] too large to lay out', { err: err.message })
        return conclude('too_large')
      }
      failures += 1
      const delay = retryDelay(err, failures)
      logger.warn('[workspace-tree] not up to date', { err: String(err), retryInMs: delay })
      if (delay !== null && !stopped) timer = setTimeout(() => void run(), delay)
    } finally {
      endedAt = Date.now()
      running = false
    }
  }
  void run()

  return {
    prepared,
    settled,
    status: () => status,
    note: () => workspaceTreeNote(status, dir, { kept, moved: options.moved }),
    refresh(now = false) {
      const age = Date.now() - endedAt
      if (!now && age < (status === 'on' || status === 'clone' ? (options.minRefreshMs ?? MIN_REFRESH_MS) : NO_TREE_REFRESH_MS)) return
      failures = 0
      void run()
    },
    async unsaved() {
      const state = status === 'on' ? await readSessionTreeState(dir) : null
      if (!state) return []
      const { changed, added, removed } = await readSessionTreeEdits(dir, state)
      const keyed = async (path: string): Promise<UnsavedChange> => {
        const entry = await lstat(join(dir, path)).catch(() => null)
        // `chmod` moves neither the size nor the time.
        return { path, key: entry ? `${entry.size}:${entry.mtimeMs}${entry.mode & 0o111 ? ':x' : ''}` : 'gone' }
      }
      const all = await Promise.all([...changed, ...added].map(keyed))
      return [...all, ...removed.map((path) => ({ path, key: 'gone' }))].sort((a, b) => (a.path < b.path ? -1 : 1))
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      memory?.stop()
    },
  }
}

/** The tree of a session's box: there from the start, or from the moment its workspace moves to one tree. */
export interface SessionWorkspaceTree extends WorkspaceTree {
  /** The workspace has one tree: this box lays it out, or says why not. */
  active(): boolean
  /** The box's flags changed ({@link ONE_TREE_FLAG} in its env): start the tree, or ask again at once. */
  follow(): void
}

/**
 * The tree of the box this daemon runs in; null in a box with no session or no
 * API. With the flag off it does nothing, makes no call and says nothing.
 * `cloned`: the agent declared a clone at this folder, so no file is laid out.
 */
export function sessionWorkspaceTree(
  box: { dir: string; cloned?: boolean; apiUrl?: string; workspaceId?: string; sessionId?: string; token?: string },
  env: NodeJS.ProcessEnv,
  onNote: () => void,
  start: typeof startWorkspaceTree = startWorkspaceTree,
): SessionWorkspaceTree | null {
  const { dir, cloned = false, apiUrl, workspaceId, sessionId, token } = box
  if (!apiUrl || !workspaceId || !sessionId || !token) return null
  let tree: WorkspaceTree | null = null
  let on = false
  const none = Promise.resolve()
  let dropped = none
  const begin = (moved: boolean) => {
    const source = sessionTreeSource({ apiUrl, workspaceId, sessionId, token, onAnswer: (status, body) => noteControlPlaneResponse(status, body) })
    tree = start({ dir, workspaceId, sessionId, source, onNote, moved, after: dropped })
  }
  const follow = (moved: boolean) => {
    const was = on
    on = enabledFeatureFlags(env).has(ONE_TREE_FLAG)
    if (!on || was) return
    if (moved) logger.info('[workspace-tree] the workspace has one tree now', { cloned, laidOut: tree !== null })
    if (cloned) return moved ? onNote() : undefined
    if (tree) return tree.refresh(true)
    begin(moved)
    if (moved) onNote()
  }
  follow(false)
  if (!tree) dropped = dropCopiedTree(dir, workspaceId, sessionId)
  return {
    get prepared() {
      return tree?.prepared ?? dropped
    },
    get settled() {
      return tree?.settled ?? none
    },
    active: () => on,
    status: () => (cloned && on ? 'clone' : (tree?.status() ?? 'none')),
    note: () => (cloned && on ? workspaceTreeNote('clone', dir) : (tree?.note() ?? null)),
    refresh: (now) => tree?.refresh(now),
    unsaved: async () => (await tree?.unsaved()) ?? [],
    stop: () => tree?.stop(),
    follow: () => follow(true),
  }
}

/**
 * Take the files of another session out of a copied `/workspace`, also where
 * the flag is off now. A folder with no tree costs one failed file open.
 */
export async function dropCopiedTree(dir: string, workspaceId: string, sessionId: string): Promise<void> {
  await dropForeignSessionTree({ dir, workspaceId, sessionId }).catch((err) => logger.error("[workspace-tree] could not take another session's files away", { err: String(err) }))
}
