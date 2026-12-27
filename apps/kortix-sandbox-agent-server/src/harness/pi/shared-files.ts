/**
 * The version check of the file tools on a shared folder.
 *
 * A shared folder (`/drives/<name>`, and the paths the workspace binds from
 * one, such as `memory/`) is live in every session that mounts it, and storage
 * keeps the last write of a file. Two agents that write one file would lose
 * the first write without a word. So on such a folder:
 *
 * - `write` replaces a file only when this session saw its current content;
 * - `edit` lands only on the content it read;
 * - after a write, the file is read once more: when another session wrote at
 *   the same moment and its write stayed, the call fails and says so.
 *
 * A refused call changes nothing: the other copy stays, and the agent still
 * has its own text. A shell command writes past this check.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { EditOperations, WriteOperations } from '@earendil-works/pi-coding-agent'
import { mountPointsUnder } from '@/lib/drive-mounts'

const DRIVES = '/drives'
/** How long another session's write that passed its own check at the same moment has to land before the second look. */
const SETTLE_MS = 250

/** The file systems of the box's shared folders, from the kernel's mount table. */
async function sharedDevices(): Promise<Set<number>> {
  const table = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '')
  const devices = new Set<number>()
  for (const point of mountPointsUnder(table, DRIVES).keys()) {
    if (point === DRIVES) continue
    const at = await stat(point).catch(() => null)
    if (at) devices.add(at.dev)
  }
  return devices
}

const digest = (content: Uint8Array | string) => createHash('sha256').update(content).digest('hex')

/** Past this size a file is told by its time and size, not by its bytes: the file tools write text, never this much. */
const HASH_MAX_BYTES = 32 * 1024 * 1024

async function currentDigest(path: string): Promise<string | null> {
  // One open file for both looks: by path, the size could be of one file and the bytes of the file that replaced it.
  const file = await open(path, 'r').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (!file) return null
  try {
    const { size, mtimeMs } = await file.stat()
    return size > HASH_MAX_BYTES ? `${size}:${mtimeMs}` : digest(await file.readFile())
  } finally {
    await file.close()
  }
}

export interface SharedFiles {
  /** The `read` tool is about to read the file. */
  noteRead(path: string): Promise<void>
  write: WriteOperations
  edit: EditOperations
}

/** `devices` and `settleMs`: a test names its own shared folders and does not wait. */
export function createSharedFiles(opts: { devices?: () => Promise<Set<number>>; settleMs?: number } = {}): SharedFiles {
  const devices = opts.devices ?? sharedDevices
  const settleMs = opts.settleMs ?? SETTLE_MS
  /** What this session last saw at each shared path, by content. */
  const seen = new Map<string, string>()

  /** Is the file (or, before it exists, its folder) on a shared folder? */
  async function shared(path: string): Promise<boolean> {
    const shares = await devices()
    if (!shares.size) return false
    const at = (await stat(path).catch(() => null)) ?? (await stat(dirname(path)).catch(() => null))
    return !!at && shares.has(at.dev)
  }

  async function replace(path: string, content: string, base: string | null | undefined): Promise<void> {
    const now = await currentDigest(path)
    if (now !== null && now !== base && now !== digest(content)) {
      throw new Error(
        base
          ? `Not written: another session or person changed ${path} since you read it. Nothing was changed. Read the file again, keep what they added, then write it.`
          : `Not written: ${path} already exists in a folder that other sessions write too, and you have not read it as it is now. Nothing was changed. Read the file first, then write it.`,
      )
    }
    // A file they deleted is written again: nothing of theirs is lost.
    await writeFile(path, content, 'utf-8')
    const mine = digest(content)
    seen.set(path, mine)
    await Bun.sleep(settleMs)
    const after = await currentDigest(path)
    if (after === mine) return
    seen.delete(path)
    throw new Error(
      `Another session changed ${path} right after you wrote it (${after === null ? 'the file is gone' : 'the file holds their text now'}). Read the file again and check that your change is in it. If it is not, add it again.`,
    )
  }

  const write: WriteOperations = {
    mkdir: async (dir) => void (await mkdir(dir, { recursive: true })),
    writeFile: async (path, content) => {
      if (!(await shared(path))) return writeFile(path, content, 'utf-8')
      await replace(path, content, seen.get(path))
    },
  }
  /** What each running edit read: the base its write lands on. pi runs one change of a file at a time. */
  const editing = new Map<string, string>()
  const edit: EditOperations = {
    access: (path) => access(path, constants.R_OK | constants.W_OK),
    readFile: async (path) => {
      const content = await readFile(path)
      editing.set(path, digest(content))
      return content
    },
    writeFile: async (path, content) => {
      const base = editing.get(path)
      editing.delete(path)
      if (!(await shared(path))) return writeFile(path, content, 'utf-8')
      await replace(path, content, base)
    },
  }
  return {
    async noteRead(path) {
      if (!(await shared(path))) return
      // Before the tool reads: a change in between makes the next write ask again, never the other way.
      const now = await currentDigest(path).catch(() => null)
      if (now) seen.set(path, now)
    },
    write,
    edit,
  }
}
