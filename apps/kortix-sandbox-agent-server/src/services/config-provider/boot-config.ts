import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as tar from 'tar'
import {
  isPlainConfigDir,
  isPlainRelativePath,
  VIEW_KEY,
  VOLUME_VERSION_ID,
  type ConfigReleaseFile,
} from './descriptor'
import { logger } from '@/lib/log/logger'
import { managedSkillsDir } from '@/lib/config/managed-skills-dir'
import { withReleaseStoreLock } from '@/lib/release-store-lock'

/**
 * The store of config releases, OUTSIDE the repository.
 *
 * WHY IT EXISTS. The runtime used to read its agents, skills, tools and
 * plugins from the working tree's config dir: the
 * project's tracked source, the session's scratch space, and the runtime's
 * config, in one directory. A config reload then wrote the base branch's files
 * into the session's tracked tree. An agent's `git add -A` swept them into a
 * session commit, and the change request's merge conflicted on a file nobody
 * in the session touched (measured 2026-09-18). The platform never writes
 * `/workspace` now.
 *
 * WHAT IT IS. One directory per config release, `<root>/<release_id>/`, built
 * from the config archive the API serves. Beside it, `<root>/<release_id>.json`
 * holds the release manifest: the file list with Git blob IDs and the compiled
 * governance. The manifest is how a restarted daemon verifies a release and
 * composes the same config without the API.
 *
 * TRUST. The descriptor arrives over TLS from the API. The archive store is
 * untrusted transport: every extracted file is hashed as a Git blob and
 * compared to the descriptor, and a file the descriptor does not list is
 * refused. The in-box agent runs as the same user with sudo, so read-only
 * mode bits only stop accidents. The guarantee is `verifyRelease`, which runs
 * at boot and before a convergence keeps the running release: a copy that
 * does not match is rebuilt or skipped.
 */

/**
 * `/opt/kortix` is the daemon's own writable state directory. The override
 * exists for tests and for images that mount that path read-only.
 */
export function bootConfigRoot(): string {
  return (process.env.KORTIX_BOOT_CONFIG_ROOT ?? '').trim() || '/opt/kortix/config'
}
const POINTER_FILE = 'current.json'
const QUARANTINE_FILE = 'quarantine.json'

/** Decompressed archive ceiling: the API's `MAX_CONFIG_TAR_BYTES`. The compressed archive is capped at `MAX_CONFIG_ARCHIVE_BYTES`. */
const MAX_EXTRACTED_BYTES = 128 * 1024 * 1024

const RELEASE_ID = /^[0-9a-f]{64}$/
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * Written INTO a release's OpenCode config dir after extraction by a daemon
 * built before the sunset: OpenCode's installer rewrote the plugin pin and the
 * lockfile at spawn, and dependencies were linked in from the image's baked
 * set. A release that daemon built still holds them, so they are neither
 * sealed nor verified after extraction. Extraction itself verifies these files
 * like every other file. At the repository root they are project files.
 */
const PLATFORM_WRITTEN = new Set(['package.json', 'bun.lock', 'bun.lockb', 'package-lock.json'])
const PLATFORM_WRITTEN_DIRS = new Set(['node_modules'])

/** Everything the daemon keeps about a release, beside its directory. */
export interface ReleaseManifest {
  release_id: string
  /** The commit; for a config volume release, the API's stand-in (no git object). */
  source_commit: string
  /** The config volume version the release was built from (`vc_…`). Absent or null for a git release. */
  source_version?: string | null
  /**
   * The OpenCode config dir a daemon built before the sunset recorded for the
   * release; its platform-written files there still verify (`isPlatformWritten`).
   * Null for every release this daemon builds: it reads no harness config dir.
   */
  config_dir: string | null
  config_tree_id: string
  /** The API path of the archive, to rebuild a tampered copy. '' when the release has none (v3, over the cap). */
  archive_url: string
  archive_bytes: number
  files: ConfigReleaseFile[]
  compiled_governance: string | null
  compiled_governance_etag: string | null
  /**
   * The API's sentence about an agent re-point, verbatim. Kept in the manifest
   * so a restarted daemon renders the same statement without asking the API.
   */
  agent_repoint_reason?: string | null
  /**
   * The session view this copy holds no file outside of: the view the release
   * was built under, or the last view `purgeToView` cut it to. Absent for a
   * release built without a view (every API before path access, the flag off).
   */
  view_key?: string | null
  /**
   * Set when a view cut removed this release's compiled governance
   * (`purgeToView`): it held config the new view does not show. Its files
   * still verify, but it is never applied from this manifest again. Boot falls
   * back past it, and only a descriptor brings the release back, with the
   * governance the view gets.
   */
  governance_removed?: boolean
}

/** `/opt/kortix/config/current.json`: the last release proven on this box. */
export interface BootConfigPointer {
  release_id: string
  source_commit: string
  config_dir: string | null
  /** The release root: the repository checkout. */
  dir: string
  proven: boolean
}

export interface QuarantineEntry {
  reason: string
  at: string
}

export function isReleaseId(value: unknown): value is string {
  return typeof value === 'string' && RELEASE_ID.test(value)
}

export function releaseDir(root: string, releaseId: string): string {
  if (!isReleaseId(releaseId)) throw new Error('boot config: release_id must be 64 hex characters')
  return join(root, releaseId)
}

function manifestPath(root: string, releaseId: string): string {
  return `${releaseDir(root, releaseId)}.json`
}

function run(command: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stderr }))
  })
}

async function managedSkillNames(dir: string | undefined): Promise<Set<string>> {
  // `undefined` means "the box's overlay", never "no managed skills".
  const entries = await readdir(dir ?? managedSkillsDir(), { withFileTypes: true }).catch(() => [])
  return new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name))
}

/**
 * A path inside a release that a daemon built before the sunset wrote after
 * extraction: the dependencies and lockfiles of the OpenCode config dir, and
 * the managed-skill overlay in the `skills/` it lands in (the root's, or the
 * config dir's own). Such a release still verifies on this daemon.
 */
function isPlatformWritten(path: string, managed: Set<string>, configDir: string | null): boolean {
  const inConfig = configDir && path.startsWith(`${configDir}/`) ? path.slice(configDir.length + 1) : null
  for (const rel of inConfig === null ? [path] : [path, inConfig]) {
    const [first, second] = rel.split('/')
    if (!first) continue
    if (rel === inConfig && PLATFORM_WRITTEN_DIRS.has(first)) return true
    if (rel === inConfig && rel === first && PLATFORM_WRITTEN.has(first)) return true
    if (first === 'skills' && second !== undefined && managed.has(second)) return true
  }
  return false
}

function gitBlobId(content: Buffer, idLength: number): string {
  const hash = createHash(idLength === 64 ? 'sha256' : 'sha1')
  hash.update(`blob ${content.length}\0`)
  hash.update(content)
  return hash.digest('hex')
}

/**
 * Every path is a plain relative path, unique, and no listed path is inside
 * another listed path. A Git tree cannot hold both `a` and `a/b`; refusing it
 * here means a listed symlink can never be the parent of a written file.
 */
function assertFileList(files: readonly ConfigReleaseFile[]): void {
  if (files.length === 0) throw new Error('boot config: a release lists no files')
  const paths = new Set<string>()
  for (const [path, mode, blob] of files) {
    if (!isPlainRelativePath(path)) throw new Error(`boot config: unsafe path ${JSON.stringify(path)}`)
    if (!['100644', '100755', '120000'].includes(mode)) throw new Error(`boot config: unsupported mode ${mode}`)
    if (!OBJECT_ID.test(blob)) throw new Error(`boot config: malformed blob ID for ${path}`)
    if (paths.has(path)) throw new Error(`boot config: duplicate path ${path}`)
    paths.add(path)
  }
  for (const path of paths) {
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      if (paths.has(parts.slice(0, depth).join('/'))) throw new Error(`boot config: ${path} is inside a listed file`)
    }
  }
}

interface ArchiveMember {
  kind: 'file' | 'symlink'
  content: Buffer
  executable: boolean
}

/** Read a `tar.gz` into memory. Directories and pax headers are skipped; anything else is refused. */
async function readArchive(archive: Buffer): Promise<Map<string, ArchiveMember>> {
  let tarBytes: Buffer
  try {
    tarBytes = gunzipSync(archive, { maxOutputLength: MAX_EXTRACTED_BYTES })
  } catch (err) {
    throw new Error(`boot config: the archive does not decompress: ${(err as Error).message}`)
  }
  const members = new Map<string, ArchiveMember>()
  const problems: string[] = []
  for await (const entry of tar.entries(tarBytes, { strict: true })) {
    const path = entry.path.replace(/\/+$/, '')
    if (entry.type === 'Directory') continue
    if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'SymbolicLink') {
      problems.push(`${path}: unsupported entry type ${entry.type}`)
      continue
    }
    if (members.has(path)) problems.push(`${path}: listed twice in the archive`)
    if (entry.type === 'SymbolicLink') {
      members.set(path, { kind: 'symlink', content: Buffer.from(entry.linkpath ?? ''), executable: false })
      continue
    }
    members.set(path, {
      kind: 'file',
      content: Buffer.from(await entry.bytes()),
      executable: ((entry.mode ?? 0) & 0o111) !== 0,
    })
  }
  if (problems.length > 0) throw new Error(`boot config: archive refused: ${problems.join('; ')}`)
  return members
}

/**
 * Extract a config archive into `staged`, and verify it on the way in.
 *
 * Nothing is written until every member has been checked: each listed file is
 * present with the listed type and blob ID, and the archive holds no file the
 * list does not name. Files are written by this code, never by `tar -x`, so an
 * archive cannot place anything outside `staged`.
 */
export async function extractConfigArchive(
  archive: Buffer,
  files: readonly ConfigReleaseFile[],
  staged: string,
): Promise<void> {
  assertFileList(files)
  const members = await readArchive(archive)
  const listed = new Map(files.map(([path, mode, blob]) => [path, { mode, blob }]))
  const unlisted = [...members.keys()].filter((path) => !listed.has(path))
  if (unlisted.length > 0) throw new Error(`boot config: archive holds unlisted files: ${unlisted.slice(0, 5).join(', ')}`)
  for (const [path, { mode, blob }] of listed) {
    const member = members.get(path)
    if (!member) throw new Error(`boot config: archive is missing ${path}`)
    if ((mode === '120000') !== (member.kind === 'symlink')) throw new Error(`boot config: ${path} has the wrong type`)
    if (gitBlobId(member.content, blob.length) !== blob) throw new Error(`boot config: ${path} does not match its blob ID`)
  }

  await mkdir(staged, { recursive: true })
  const symlinks: Array<[string, Buffer]> = []
  for (const [path, { mode }] of listed) {
    const member = members.get(path)!
    const target = join(staged, path)
    await mkdir(dirname(target), { recursive: true })
    if (mode === '120000') symlinks.push([target, member.content])
    else await writeFile(target, member.content, { mode: mode === '100755' ? 0o755 : 0o644 })
  }
  // Last, so no written file can pass through a link.
  for (const [target, linkText] of symlinks) await symlink(linkText.toString('utf8'), target)
}

async function writeStoreJson(root: string, name: string, value: unknown, destination = () => join(root, name)): Promise<void> {
  await mkdir(root, { recursive: true })
  const staged = join(root, `${name}.${randomUUID()}.tmp`)
  await writeFile(staged, `${JSON.stringify(value)}\n`, { mode: 0o644 })
  await rename(staged, destination())
}

export async function writeReleaseManifest(root: string, manifest: ReleaseManifest): Promise<void> {
  await writeStoreJson(root, `${manifest.release_id}.json`, manifest, () => manifestPath(root, manifest.release_id))
}

/** The manifest of a release in the store, or null when it is missing or malformed. */
export async function readReleaseManifest(root: string, releaseId: string): Promise<ReleaseManifest | null> {
  try {
    const parsed = JSON.parse(await readFile(manifestPath(root, releaseId), 'utf8')) as ReleaseManifest
    if (parsed.release_id !== releaseId) return null
    if (!OBJECT_ID.test(parsed.source_commit) || !OBJECT_ID.test(parsed.config_tree_id)) return null
    if (parsed.source_version != null && (typeof parsed.source_version !== 'string' || !VOLUME_VERSION_ID.test(parsed.source_version))) return null
    if (parsed.config_dir !== null && (typeof parsed.config_dir !== 'string' || !isPlainConfigDir(parsed.config_dir))) return null
    if (typeof parsed.archive_url !== 'string' || !Array.isArray(parsed.files)) return null
    if (parsed.compiled_governance !== null && typeof parsed.compiled_governance !== 'string') return null
    if (parsed.compiled_governance_etag !== null && typeof parsed.compiled_governance_etag !== 'string') return null
    if (
      parsed.agent_repoint_reason !== undefined &&
      parsed.agent_repoint_reason !== null &&
      typeof parsed.agent_repoint_reason !== 'string'
    ) {
      return null
    }
    if (parsed.view_key != null && (typeof parsed.view_key !== 'string' || !VIEW_KEY.test(parsed.view_key))) return null
    if (parsed.governance_removed !== undefined && typeof parsed.governance_removed !== 'boolean') return null
    assertFileList(parsed.files)
    return parsed
  } catch {
    return null
  }
}

/**
 * Build `<root>/<release_id>` from a downloaded archive.
 *
 * Extract and verify into `<release_id>.<uuid>.tmp`, seal the project files,
 * then rename into place. A reader never sees a half-built release.
 */
export async function materializeRelease(input: {
  root?: string
  manifest: ReleaseManifest
  archive: Buffer
  managedSkillsDir?: string
}): Promise<{ dir: string }> {
  return install(input, 'archive', (staged) => extractConfigArchive(input.archive, input.manifest.files, staged))
}

/**
 * Build `<root>/<release_id>` from a directory that holds the release's
 * commit at its repository paths: an extracted project snapshot, or a fetch
 * of the commit. Only the listed files are taken, and each is verified
 * against its blob ID where it lands, so extra entries (`.git`, paths the
 * release leaves out) never become the release. Neither source has a size cap
 * of its own.
 */
export async function materializeReleaseFromTree(input: {
  root?: string
  manifest: ReleaseManifest
  source: string
  transport: 'snapshot' | 'git'
  managedSkillsDir?: string
}): Promise<{ dir: string }> {
  return install(input, input.transport, (staged) => stageFromTree(input.source, input.manifest.files, staged))
}

/** Stage, seal, rename into place, write the manifest. */
async function install(
  input: { root?: string; manifest: ReleaseManifest; managedSkillsDir?: string },
  transport: 'archive' | 'snapshot' | 'git',
  stage: (staged: string) => Promise<void>,
): Promise<{ dir: string }> {
  const root = input.root ?? bootConfigRoot()
  const { manifest } = input
  const dir = releaseDir(root, manifest.release_id)
  await mkdir(root, { recursive: true })
  const staged = `${dir}.${randomUUID()}.tmp`
  try {
    await stage(staged)
    // The managed-skill names `seal` skips are read under the lock the overlay is written under.
    await withReleaseStoreLock(async () => {
      await seal(staged, manifest.files, await managedSkillNames(input.managedSkillsDir), manifest.config_dir)
    })
    if (existsSync(dir)) await removeTree(dir)
    await rename(staged, dir)
    // The root is sealed AFTER the rename: renaming a directory needs write
    // permission on the directory itself, so a sealed staging dir cannot be
    // moved into place (EACCES on `rename`).
    await chmod(dir, 0o555).catch(() => undefined)
    await writeReleaseManifest(root, manifest)
  } catch (err) {
    await removeTree(staged).catch(() => undefined)
    throw err
  }
  logger.info('[boot-config] release materialized', {
    releaseId: manifest.release_id,
    sourceCommit: manifest.source_commit,
    sourceVersion: manifest.source_version ?? null,
    dir,
    files: manifest.files.length,
    transport,
  })
  return { dir }
}

/** The Git blob ID of a regular file, streamed. Null when `path` is not a regular file (a symlink is never followed). */
async function fileBlobId(path: string, idLength: number): Promise<string | null> {
  let fh
  try {
    // Reject non-regular files by descriptor type without waiting for them to open.
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') return null
    throw err
  }
  try {
    const stat = await fh.stat()
    if (!stat.isFile()) return null
    const hash = createHash(idLength === 64 ? 'sha256' : 'sha1')
    hash.update(`blob ${stat.size}\0`)
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(1024 * 1024, stat.size)))
    let read = 0
    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, read)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
      read += bytesRead
    }
    return read === stat.size ? hash.digest('hex') : null
  } finally {
    await fh.close()
  }
}

/**
 * Move every listed file from `source` into `staged` and verify it there.
 * Hashing the staged file, not the source, leaves no gap between the check
 * and the use: nothing else writes into a staging directory.
 */
async function stageFromTree(source: string, files: readonly ConfigReleaseFile[], staged: string): Promise<void> {
  assertFileList(files)
  await mkdir(staged, { recursive: true })
  const symlinks: Array<[string, string]> = []
  for (const [path, mode, blob] of files) {
    const from = join(source, path)
    const target = join(staged, path)
    await mkdir(dirname(target), { recursive: true })
    if (mode === '120000') {
      const link = await readlink(from).catch(() => null)
      if (link === null || gitBlobId(Buffer.from(link), blob.length) !== blob) {
        throw new Error(`boot config: ${path} does not match its blob ID in ${source}`)
      }
      symlinks.push([target, link])
      continue
    }
    try {
      await rename(from, target)
    } catch (err) {
      throw new Error(`boot config: ${path} is not in ${source}: ${(err as Error).message}`)
    }
    if ((await fileBlobId(target, blob.length)) !== blob) {
      throw new Error(`boot config: ${path} does not match its blob ID in ${source}`)
    }
    await chmod(target, mode === '100755' ? 0o755 : 0o644)
  }
  // Last, so no written file can pass through a link.
  for (const [target, link] of symlinks) await symlink(link, target)
}

/**
 * Drop the write bit on every project file, on the directories that hold only
 * project files, on `skills/`, and on the release root.
 *
 * The root and `skills/` used to stay writable so the installer and the
 * overlay could create entries there. That left a hole with a bad failure
 * mode, measured on a Daytona box on 2026-09-24 (release `7a60e568`, one
 * session): an agent's `write` tool answered "Wrote file successfully."
 * for `<release>/skills/<name>/SKILL.md` and for a root-level file, and the
 * next convergence then failed `verifyRelease`, rebuilt the release and
 * restarted the runtime. The user got a success message, the file vanished,
 * and the runtime restarted with nothing said. Reproduced 4 times.
 *
 * A write that will be reverted must fail where it happens, so both are
 * sealed now. No writer needs them today: pi installs no dependencies into a
 * release and reads the managed-skill overlay from its own dir. What a daemon
 * built before the sunset wrote there stays out of the seal
 * (`isPlatformWritten`).
 *
 * The ROOT is sealed by `materializeRelease` after the rename, not here:
 * renaming a directory needs write permission on the directory itself.
 *
 * `pruneBootConfigs` already runs `chmod -R u+w` before deleting a release,
 * so the root's mode does not strand an old copy.
 */
async function seal(
  dir: string,
  files: readonly ConfigReleaseFile[],
  managed: Set<string>,
  configDir: string | null,
): Promise<void> {
  const sealedDirs = new Set<string>()
  for (const [path, mode] of files) {
    if (isPlatformWritten(path, managed, configDir)) continue
    if (mode !== '120000') await chmod(join(dir, path), mode === '100755' ? 0o555 : 0o444)
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth++) sealedDirs.add(parts.slice(0, depth).join('/'))
  }
  // Deepest first, so a parent is still writable while its children are
  // sealed. `skills/` joins the set; the ROOT is sealed by the caller after
  // the staging directory is renamed into place.
  sealedDirs.add('skills')
  for (const rel of [...sealedDirs].sort((a, b) => b.length - a.length)) {
    await chmod(join(dir, rel), 0o555).catch(() => undefined)
  }
}

export interface ReleaseVerifyInput {
  /** The release root. */
  dir: string
  files: readonly ConfigReleaseFile[]
  /** The release's OpenCode config dir, where a daemon built before the sunset wrote dependencies. */
  configDir?: string | null
  managedSkillsDir?: string
}

/**
 * Is every project file in `dir` byte-identical to the release's file list,
 * and is nothing added? Never throws: anything unreadable is "no".
 */
export async function verifyRelease(input: ReleaseVerifyInput): Promise<boolean> {
  return (await verifyReleaseDetail(input)).ok
}

/** `verifyRelease` with the first problem it found, for the log. */
export function verifyReleaseDetail(input: ReleaseVerifyInput): Promise<{ ok: true } | { ok: false; problem: string }> {
  return withReleaseStoreLock(() => verifyReleaseUnlocked(input))
}

/** A link is compared by its target text, never followed. */
async function symlinkBlobId(path: string, idLength: number): Promise<string | null> {
  try {
    return gitBlobId(Buffer.from(await readlink(path)), idLength)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EINVAL') return null // not a symlink
    throw err
  }
}

async function verifyReleaseUnlocked(
  input: ReleaseVerifyInput,
): Promise<{ ok: true } | { ok: false; problem: string }> {
  let managed = new Set<string>()
  try {
    assertFileList(input.files)
    managed = await managedSkillNames(input.managedSkillsDir)
    const configDir = input.configDir ?? null
    // Finish each bounded batch under the lock, reporting its first failure in manifest order.
    for (let i = 0; i < input.files.length; i += 4) {
      const problems = await Promise.all(input.files.slice(i, i + 4).map(async ([path, mode, blob]) => {
        if (isPlatformWritten(path, managed, configDir)) return null
        try {
          const onDisk = join(input.dir, path)
          const actual = await (mode === '120000' ? symlinkBlobId(onDisk, blob.length) : fileBlobId(onDisk, blob.length))
          if (actual === null) return `${path} has the wrong type`
          if (actual !== blob) return `${path} does not match its blob ID`
          return null
        } catch (err) {
          return `${(err as Error).message} (managed overlay names: ${managed.size})`
        }
      }))
      const problem = problems.find(value => value !== null)
      if (problem !== undefined) return { ok: false, problem }
    }
    // Nothing may be ADDED either: a new skill, extension or project tool
    // beside the listed files would be loaded like any other.
    const listed = new Set(input.files.map(([path]) => path))
    for (const path of await walkFiles(input.dir, managed, configDir, listed)) {
      if (!listed.has(path)) {
        return { ok: false, problem: `${path} is not in the release (managed overlay names: ${managed.size})` }
      }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, problem: `${(err as Error).message} (managed overlay names: ${managed.size})` }
  }
}

/**
 * Every file in a release that the platform did not write, relative to `dir`.
 * Dot entries at the root and at the top of the OpenCode config dir that hold
 * no listed file are left out: they are installer and OpenCode output that a
 * daemon built before the sunset left there (`.package-lock.json`,
 * `.gitignore`), and pi reads none of them as config. A tracked dot entry
 * (`.kortix/`, a committed `.gitignore`) is walked like any other.
 */
async function walkFiles(
  dir: string,
  managed: Set<string>,
  configDir: string | null,
  listed: ReadonlySet<string>,
  prefix = '',
): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (isPlatformWritten(path, managed, configDir)) continue
    if ((!prefix || prefix === configDir) && entry.name.startsWith('.') && !holdsListed(listed, path)) continue
    if (entry.isDirectory()) found.push(...(await walkFiles(dir, managed, configDir, listed, path)))
    else found.push(path)
  }
  return found
}

function holdsListed(listed: ReadonlySet<string>, path: string): boolean {
  if (listed.has(path)) return true
  const prefix = `${path}/`
  for (const file of listed) if (file.startsWith(prefix)) return true
  return false
}

function insideRoot(root: string, dir: string): boolean {
  const rel = relative(resolve(root), resolve(dir))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`)
}

/** The last release proven on this box, or null. */
export async function readBootConfigPointer(root: string = bootConfigRoot()): Promise<BootConfigPointer | null> {
  try {
    const parsed = JSON.parse(await readFile(join(root, POINTER_FILE), 'utf8')) as Partial<BootConfigPointer>
    if (!isReleaseId(parsed.release_id)) return null
    if (typeof parsed.source_commit !== 'string' || !OBJECT_ID.test(parsed.source_commit)) return null
    const configDir = parsed.config_dir ?? null
    if (configDir !== null && (typeof configDir !== 'string' || !isPlainConfigDir(configDir))) return null
    if (typeof parsed.dir !== 'string' || typeof parsed.proven !== 'boolean') return null
    // The file sits in a directory the in-box agent can write. A pointer is only
    // honoured when it names the release's own directory inside the store, so it
    // cannot aim the runtime at an arbitrary directory.
    if (!insideRoot(root, parsed.dir) || resolve(parsed.dir) !== resolve(releaseDir(root, parsed.release_id))) return null
    return {
      release_id: parsed.release_id,
      source_commit: parsed.source_commit,
      config_dir: configDir,
      dir: resolve(parsed.dir),
      proven: parsed.proven,
    }
  } catch {
    return null
  }
}

/** Written only after a proven promotion. */
export async function activateBootConfig(root: string, pointer: BootConfigPointer): Promise<void> {
  await writeStoreJson(root, POINTER_FILE, pointer)
}

export async function deactivateBootConfig(root: string = bootConfigRoot()): Promise<void> {
  await rm(join(root, POINTER_FILE), { force: true })
}

/** Release IDs that failed on this box. A new release ID is never blocked by an old one. */
export async function readQuarantine(root: string = bootConfigRoot()): Promise<Record<string, QuarantineEntry>> {
  try {
    const parsed = JSON.parse(await readFile(join(root, QUARANTINE_FILE), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const entries: Record<string, QuarantineEntry> = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = value as Partial<QuarantineEntry> | null
      if (isReleaseId(id) && entry && typeof entry.reason === 'string' && typeof entry.at === 'string') {
        entries[id] = { reason: entry.reason, at: entry.at }
      }
    }
    return entries
  } catch {
    return {}
  }
}

export async function quarantineRelease(root: string, releaseId: string, reason: string): Promise<void> {
  if (!isReleaseId(releaseId)) return
  const entries = await readQuarantine(root)
  entries[releaseId] = { reason: reason.slice(0, 500), at: new Date().toISOString() }
  await writeStoreJson(root, QUARANTINE_FILE, entries)
}

async function removeTree(dir: string): Promise<void> {
  // Sealed directories refuse `rm` until the write bit is back.
  await run('chmod', ['-R', 'u+w', dir]).catch(() => undefined)
  await rm(dir, { recursive: true, force: true })
}

/**
 * Remove abandoned staging entries, not materialized releases. Conversation
 * history and bootstrap symlinks can still name any earlier release, even
 * after a daemon restart. The session sandbox owns their lifetime.
 * Keeping bytes does not authorize them: boot still verifies the chosen release.
 * Only a change of session view takes files out of them (`purgeToView`).
 */
export async function pruneBootConfigs(root: string, keep: readonly string[]): Promise<void> {
  const kept = new Set(keep)
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === POINTER_FILE || entry.name === QUARANTINE_FILE) continue
    const id = entry.name.slice(0, 64)
    // ponytail: retain releases for the sandbox lifetime; add reference tracking only if disk use requires reclamation.
    if ((kept.has(id) || isReleaseId(id)) && (entry.name === id || entry.name === `${id}.json`)) continue
    const path = join(root, entry.name)
    if (entry.isDirectory()) await removeTree(path).catch(() => undefined)
    else if (entry.name.endsWith('.json') || entry.name.endsWith('.tmp')) await rm(path, { force: true }).catch(() => undefined)
  }
}

/**
 * How a change of session view cuts the releases kept on this box: the one
 * switch for A5 design OQ4 (AD34, decided 2026-12-11: `'files'`).
 *
 * - `'files'` (decided, built): delete from every kept release each
 *   file the new release does not list. A path that stays visible keeps
 *   working through its old absolute path, so the 2026-11-21 retention rule
 *   still holds for every path the session may read.
 * - `'releases'`: remove every kept release whole. Simpler, but it breaks every
 *   old path, the visible ones too (trap T23).
 */
export function viewPurgeMode(): 'files' | 'releases' {
  return 'files'
}

export interface ViewPurgeResult {
  /** Kept releases cut to the view: files deleted where hidden, manifest rewritten. */
  cut: number
  /** Kept releases removed whole: none of their files stays visible, or the mode removes releases. */
  removed: number
  /** Files and symlinks deleted from kept releases. */
  files: number
  /** Kept manifests whose compiled governance was removed: it was not the new release's. */
  governance: number
}

/** What a quarantine reason says after a view cut: the daemon's own error text may name a hidden path. */
export const QUARANTINE_REASON_AFTER_VIEW_CUT = 'quarantined before the session view changed'

/**
 * Cut every release kept on this box to a session view (A5.2). After it, no
 * byte from outside the view stays in a kept release or its manifest.
 *
 * Releases stay on disk for the sandbox's lifetime (`pruneBootConfigs`), so a
 * file the session may no longer read would outlive a view change in an older
 * release (design gap G5, trap T23). For each kept release not yet cut to
 * `view.key`:
 *
 *   1. delete every file and symlink in it that `files` does not list;
 *   2. remove the folders that leaves empty: no folder name of a hidden path stays;
 *   3. rewrite its `<id>.json` to the files it still holds, stamped with the
 *      view, so `verifyRelease` passes against it at the next boot. A compiled
 *      governance other than the new release's is removed with it
 *      (`cutManifest`, trap T22).
 *
 * A release that keeps no listed file is removed whole, except `running`: the
 * runtime runs from that folder, so it stays, emptied, and only its manifest
 * goes. Quarantine reasons are rewritten to one fixed sentence.
 *
 * Within one view nothing changes: a release already stamped with `view.key`
 * (cut to it, or built under it) is skipped, so a file a newer version deletes
 * stays in the older releases of that view (the 2026-11-21 retention rule).
 * Files are deleted before the manifest is rewritten, and a manifest before
 * its folder is removed: a purge that stops halfway leaves the release
 * unstamped, and the next purge finishes it.
 *
 * Paths decide visibility, not blob IDs: an older copy of a path the view
 * still shows stays. No view (every API before path access, and the flag off):
 * nothing is cut. The caller never cuts to a descriptor without a file list
 * (`files: null`): that says nothing about which paths stay visible.
 */
export async function purgeToView(input: {
  root?: string
  view: { key: string } | null | undefined
  /** The new release's file list: every path the view shows. */
  files: readonly ConfigReleaseFile[]
  /** The new release's compiled governance etag: a kept manifest with another one loses its governance. */
  governanceEtag: string | null
  /** The release the runtime runs, if any: its folder is never removed. */
  running?: string | null
}): Promise<ViewPurgeResult> {
  const result: ViewPurgeResult = { cut: 0, removed: 0, files: 0, governance: 0 }
  const { view } = input
  if (!view) return result
  const root = input.root ?? bootConfigRoot()
  const visible = new Set(input.files.map(([path]) => path))
  // `verifyRelease` walks a release under this lock: it never sees a half-cut one.
  await withReleaseStoreLock(async () => {
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !isReleaseId(entry.name)) continue
      const id = entry.name
      const manifest = await readReleaseManifest(root, id)
      if (manifest?.view_key === view.key) continue
      if (viewPurgeMode() === 'releases' && id !== input.running) {
        await removeRelease(root, id)
        result.removed += 1
        continue
      }
      const dir = releaseDir(root, id)
      const held = await listEntries(dir)
      const hidden = held.filter((path) => !visible.has(path))
      await deleteEntries(dir, hidden)
      result.files += hidden.length
      const kept = manifest ? manifest.files.filter(([path]) => visible.has(path)) : []
      if (manifest && kept.length > 0) {
        const cut = cutManifest(manifest, kept, view.key, input.governanceEtag)
        await writeReleaseManifest(root, cut)
        result.cut += 1
        if (cut.compiled_governance_etag !== manifest.compiled_governance_etag) result.governance += 1
      } else if (id === input.running) {
        // The runtime runs from this folder: it stays, and no manifest names a hidden path.
        await rm(manifestPath(root, id), { force: true })
        result.cut += 1
      } else if (manifest !== null || hidden.length === held.length) {
        await removeRelease(root, id)
        result.removed += 1
      }
    }
    if (result.cut + result.removed > 0) await rewriteQuarantineReasons(root)
  })
  if (result.cut + result.removed > 0) {
    // Counts only: the log never names a hidden path.
    logger.info('[boot-config] kept releases cut to the session view', { view: view.key.slice(0, 12), ...result })
  }
  return result
}

/**
 * A kept manifest cut to a view: only the files that stay visible, stamped
 * with the view. A compiled governance other than the new release's goes, and
 * the re-point sentence with it: it may hold config the view does not show
 * (another agent's prompt, trap T22). A release that lost a governance is
 * marked `governance_removed` and never applied from its manifest again.
 */
function cutManifest(
  manifest: ReleaseManifest,
  files: ConfigReleaseFile[],
  viewKey: string,
  governanceEtag: string | null,
): ReleaseManifest {
  const cut: ReleaseManifest = { ...manifest, files, view_key: viewKey }
  if (manifest.compiled_governance_etag === governanceEtag) return cut
  return {
    ...cut,
    compiled_governance: null,
    compiled_governance_etag: null,
    agent_repoint_reason: null,
    ...(manifest.compiled_governance !== null ? { governance_removed: true } : {}),
  }
}

/** Keep every quarantine entry, but not its text: the daemon's error message may name a hidden path. */
async function rewriteQuarantineReasons(root: string): Promise<void> {
  const entries = await readQuarantine(root)
  const ids = Object.keys(entries).filter((id) => entries[id]!.reason !== QUARANTINE_REASON_AFTER_VIEW_CUT)
  if (ids.length === 0) return
  for (const id of ids) entries[id] = { ...entries[id]!, reason: QUARANTINE_REASON_AFTER_VIEW_CUT }
  await writeStoreJson(root, QUARANTINE_FILE, entries)
}

/**
 * Does every release kept on this box hold nothing outside view `key`: built
 * under it, or cut to it? True when the store holds no release. A release
 * without a readable manifest is unknown: false.
 */
export async function releasesCutTo(root: string, key: string): Promise<boolean> {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !isReleaseId(entry.name)) continue
    if ((await readReleaseManifest(root, entry.name))?.view_key !== key) return false
  }
  return true
}

/** Every file and symlink in `dir`, relative to it. A symlink is listed, never followed. */
async function listEntries(dir: string, prefix = ''): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...(await listEntries(dir, path)))
    else found.push(path)
  }
  return found
}

/**
 * Delete `paths` (files and symlinks, relative to `dir`) from a sealed
 * release, then the folders that leaves empty. A folder gets its write bit back
 * only while an entry in it is deleted, then its own mode again: what stays is
 * sealed exactly as before.
 */
async function deleteEntries(dir: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  const modes = new Map<string, number>()
  const writable = async (folder: string) => {
    if (modes.has(folder)) return
    const mode = (await lstat(folder)).mode & 0o7777
    modes.set(folder, mode)
    await chmod(folder, mode | 0o700)
  }
  const folders = new Set<string>()
  try {
    for (const path of paths) {
      const target = join(dir, path)
      await writable(dirname(target))
      await unlink(target).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err
      })
      const parts = path.split('/')
      for (let depth = 1; depth < parts.length; depth++) folders.add(parts.slice(0, depth).join('/'))
    }
    // Deepest first, so a folder that held only emptied folders goes too.
    for (const rel of [...folders].sort((a, b) => b.split('/').length - a.split('/').length)) {
      const folder = join(dir, rel)
      if ((await readdir(folder)).length > 0) continue
      await writable(dirname(folder))
      await rmdir(folder)
      modes.delete(folder)
    }
  } finally {
    for (const [folder, mode] of modes) await chmod(folder, mode).catch(() => undefined)
  }
}

/** Remove a kept release: its manifest first (it names every path), then its folder. */
async function removeRelease(root: string, releaseId: string): Promise<void> {
  await rm(manifestPath(root, releaseId), { force: true })
  await removeTree(releaseDir(root, releaseId))
}
