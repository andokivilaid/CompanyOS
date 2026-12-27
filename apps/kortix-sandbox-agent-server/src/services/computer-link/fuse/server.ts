/**
 * The FUSE server behind `/computer`: reads kernel requests from the device,
 * answers each from the person's computer (`ComputerFs`).
 *
 * Every request runs on its own: a slow read never holds up a `stat` behind
 * it, and each reply goes out whole in one write. The mount root is the
 * computer's `/`. Before the first hello the root lists the macOS roots
 * (`Users`, `private`, `var`), so `/Users → /computer/Users` resolves before
 * any link; after it, the first components of the hello's `mapPaths` that
 * exist on the computer. Every request that needs the computer first waits up
 * to 10 s for a link, then fails: ENOENT for a top-level lookup, EIO for the rest.
 */
import { COMPUTER_LINK_MAX_IO, type ComputerHello, type ComputerStat } from '@kortix/api-contract/computer-link'
import { logger } from '@/lib/log/logger'
import { ComputerFsError, type ComputerFs } from '../computer-fs'
import { NodeTable, ROOT } from './nodes'
import {
  AttrOut,
  BatchForgetIn,
  CreateIn,
  cString,
  decode,
  DirBuffer,
  direntType,
  encode,
  EntryOut,
  ERRNO,
  errnoFor,
  FATTR,
  FOPEN_KEEP_CACHE,
  ForgetIn,
  ForgetOne,
  GetxattrIn,
  GetxattrOut,
  InitFlag,
  InitIn,
  InitOut,
  KERNEL_MAJOR,
  KERNEL_MINOR,
  MkdirIn,
  O_EXCL,
  Opcode,
  OpenOut,
  parseRequest,
  ReadIn,
  ReleaseIn,
  Rename2In,
  RenameIn,
  replyBytes,
  S_IFDIR,
  S_IFIFO,
  S_IFLNK,
  S_IFREG,
  SetattrIn,
  StatfsOut,
  WriteIn,
  WriteOut,
  type AttrValues,
  type EntryValues,
  type RequestHeader,
} from './protocol'

/** The `/dev/fuse` descriptor, as functions: a test drives the server with byte buffers. */
export interface FuseDevice {
  /** Reads one request into `buffer`. Rejects with `code: 'ENODEV'` once the mount is gone. */
  read(buffer: Uint8Array): Promise<number>
  /** Writes one whole reply. */
  write(bytes: Uint8Array): void
}

export interface FuseServerOptions {
  /** Every file shows this owner. */
  uid: number
  gid: number
  /** Where the kernel mounts this server: an absolute symlink target on the computer is mapped under it. */
  mountPoint: string
}

export interface FuseServer {
  /** Resolves when the device is gone (unmounted) or `stop()` was called. */
  readonly done: Promise<void>
  stop(): void
}

export const MAX_WRITE = 1024 * 1024
/** A request is at most a WRITE header and `MAX_WRITE` bytes; the kernel refuses a smaller read buffer. */
const READ_BUFFER = MAX_WRITE + 64 * 1024
const MAX_PAGES = 256
const INIT_FLAGS = InitFlag.ASYNC_READ | InitFlag.BIG_WRITES | InitFlag.DO_READDIRPLUS | InitFlag.READDIRPLUS_AUTO | InitFlag.PARALLEL_DIROPS | InitFlag.MAX_PAGES
/** How long a request waits for the computer to link. */
const READY_WAIT_MS = 10_000
/** Names and attributes are trusted this long (seconds). */
const TTL = 1
const BLOCK = 4096
/** The roots a Mac's paths start with, listed before the first hello. */
const MAC_ROOTS = ['Users', 'private', 'var']

class Errno extends Error {
  constructor(readonly errno: number) {
    super(`errno ${errno}`)
  }
}

type ListEntry = { name: string; mode: number; ino: number; stat?: ComputerStat }
type Reply = Uint8Array | null

const join = (parent: string, name: string) => (parent === '/' ? `/${name}` : `${parent}/${name}`)
const validName = (name: string) => name.length > 0 && name !== '.' && name !== '..' && !name.includes('/')

export function serveFuse(fs: ComputerFs, device: FuseDevice, opts: FuseServerOptions): FuseServer {
  const session = new FuseSession(fs, device, opts)
  return { done: session.run(), stop: () => session.stop() }
}

class FuseSession {
  private readonly table = new NodeTable()
  private readonly files = new Map<number, number>()
  private readonly dirs = new Map<number, { nodeid: number; entries: ListEntry[] }>()
  private nextFh = 1
  private stopped = false
  private rootListing: { hello: ComputerHello; entries: ListEntry[] } | null = null
  private readonly loggedAt = new Map<string, number>()
  private readonly startedMs = Date.now()
  private readonly mountPoint: string

  constructor(
    private readonly fs: ComputerFs,
    private readonly device: FuseDevice,
    private readonly opts: FuseServerOptions,
  ) {
    this.mountPoint = opts.mountPoint.replace(/\/+$/, '')
  }

  stop() {
    this.stopped = true
  }

  async run(): Promise<void> {
    const buffer = new Uint8Array(READ_BUFFER)
    while (!this.stopped) {
      let length: number
      try {
        length = await this.device.read(buffer)
      } catch (err) {
        const code = (err as { code?: string }).code
        // ENOENT: the kernel dropped an interrupted request before it was read.
        if (code === 'ENOENT' || code === 'EINTR' || code === 'EAGAIN') continue
        if (code !== 'ENODEV') logger.warn('[computer] /computer: reading the FUSE device failed; the mount stops', { error: String(err) })
        return
      }
      const request = parseRequest(buffer.slice(0, length))
      if (request) this.dispatch(request.header, request.body)
    }
  }

  private dispatch(header: RequestHeader, body: Uint8Array) {
    void this.handle(header, body).then(
      (reply) => reply && this.send(reply),
      (err) => this.send(replyBytes(header.unique, this.errnoOf(err, header.opcode))),
    )
  }

  private send(reply: Uint8Array) {
    try {
      this.device.write(reply)
    } catch {
      // ENOENT: the request was interrupted and the kernel no longer waits for it.
    }
  }

  private errnoOf(err: unknown, opcode: number): number {
    if (err instanceof Errno) return err.errno
    if (err instanceof ComputerFsError) return errnoFor(err.code)
    // Anything else is a bug or a dropped link: EIO, logged once a minute per op.
    const op = Object.entries(Opcode).find(([, n]) => n === opcode)?.[0] ?? String(opcode)
    const now = Date.now()
    if (now - (this.loggedAt.get(op) ?? 0) >= 60_000) {
      this.loggedAt.set(op, now)
      logger.warn(`[computer] /computer: ${op} failed (EIO)`, { error: err instanceof Error ? err.message : String(err) })
    }
    return ERRNO.EIO
  }

  private ok(unique: bigint, ...parts: Uint8Array[]): Uint8Array {
    return replyBytes(unique, 0, parts)
  }

  // ── the computer ──

  /** Resolves `true` once a computer is linked, `false` after at most READY_WAIT_MS. */
  private async linked(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), READY_WAIT_MS)))
    try {
      return await Promise.race([this.fs.ready(READY_WAIT_MS).catch(() => false), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The node's computer path, once the computer is linked. */
  private async need(nodeid: number): Promise<string> {
    const path = this.pathOf(nodeid)
    if (!(await this.linked())) throw new Errno(ERRNO.EIO)
    return path
  }

  private pathOf(nodeid: number): string {
    const path = this.table.path(nodeid)
    if (path === null) throw new Errno(ERRNO.ENOENT)
    return path
  }

  // ── attributes ──

  private attr(ino: number, st: ComputerStat): AttrValues {
    const type = st.type === 'dir' ? S_IFDIR : st.type === 'file' ? S_IFREG : st.type === 'symlink' ? S_IFLNK : S_IFIFO
    // A protected entry (`mode: 0`) stays mode 0: default_permissions refuses it.
    let perm = st.type === 'symlink' ? 0o777 : st.mode & 0o7777
    if (this.fs.hello()?.readOnly && st.type !== 'symlink') perm &= ~0o222
    const time = (ms: number) => {
      const clamped = Math.max(0, ms)
      const sec = Math.floor(clamped / 1000)
      return [sec, Math.min(999_999_999, Math.round((clamped - sec * 1000) * 1e6))] as const
    }
    const [atime, atimensec] = time(st.atimeMs)
    const [mtime, mtimensec] = time(st.mtimeMs)
    const [ctime, ctimensec] = time(st.ctimeMs)
    return {
      ino, size: st.size, blocks: Math.ceil(st.size / 512), atime, mtime, ctime, atimensec, mtimensec, ctimensec,
      mode: type | perm, nlink: st.nlink || (st.type === 'dir' ? 2 : 1), uid: this.opts.uid, gid: this.opts.gid, rdev: 0, blksize: BLOCK, flags: 0,
    }
  }

  private rootAttr(): AttrValues {
    return this.attr(ROOT, { type: 'dir', size: 0, mode: 0o755, mtimeMs: this.startedMs, atimeMs: this.startedMs, ctimeMs: this.startedMs, ino: ROOT, nlink: 2 })
  }

  private entry(nodeid: number, st: ComputerStat): EntryValues {
    return { nodeid, generation: 0, entry_valid: TTL, attr_valid: TTL, entry_valid_nsec: 0, attr_valid_nsec: 0, attr: this.attr(nodeid, st) }
  }

  private attrOut(attr: AttrValues): Uint8Array {
    return encode(AttrOut, { attr_valid: TTL, attr_valid_nsec: 0, attr })
  }

  // ── requests ──

  private async handle(header: RequestHeader, body: Uint8Array): Promise<Reply> {
    const { opcode, unique, nodeid } = header
    switch (opcode) {
      case Opcode.INIT:
        return this.init(unique, body)
      case Opcode.DESTROY:
      case Opcode.ACCESS: // default_permissions: the kernel checks the mode bits
      case Opcode.FLUSH: // writes go to the computer as they arrive: nothing is held here
      case Opcode.FSYNC:
      case Opcode.FSYNCDIR:
        return this.ok(unique)
      case Opcode.FORGET:
        this.table.forget(nodeid, decode(ForgetIn, body).nlookup)
        return null
      case Opcode.BATCH_FORGET:
        return this.batchForget(body)
      case Opcode.INTERRUPT:
        return null
      case Opcode.LOOKUP:
        return this.lookup(unique, nodeid, body)
      case Opcode.GETATTR:
        if (nodeid === ROOT) return this.ok(unique, this.attrOut(this.rootAttr()))
        return this.ok(unique, this.attrOut(this.attr(nodeid, await this.fs.lstat(await this.need(nodeid)))))
      case Opcode.SETATTR:
        return this.setattr(unique, nodeid, body)
      case Opcode.READLINK:
        return this.readlink(unique, nodeid)
      case Opcode.MKDIR:
        return this.mkdir(unique, nodeid, body)
      case Opcode.CREATE:
        return this.create(unique, nodeid, body)
      case Opcode.UNLINK:
      case Opcode.RMDIR:
        return this.remove(unique, nodeid, body, opcode === Opcode.RMDIR)
      case Opcode.RENAME:
      case Opcode.RENAME2:
        return this.rename(unique, nodeid, body, opcode === Opcode.RENAME2)
      case Opcode.OPEN:
        return this.open(unique, nodeid)
      case Opcode.READ:
        return this.read(unique, body)
      case Opcode.WRITE:
        return this.write(unique, body)
      case Opcode.RELEASE:
        this.files.delete(decode(ReleaseIn, body).fh)
        return this.ok(unique)
      case Opcode.OPENDIR:
        return this.opendir(unique, nodeid)
      case Opcode.READDIR:
      case Opcode.READDIRPLUS:
        return this.readdir(unique, body, opcode === Opcode.READDIRPLUS)
      case Opcode.RELEASEDIR:
        this.dirs.delete(decode(ReleaseIn, body).fh)
        return this.ok(unique)
      case Opcode.STATFS:
        // The computer's free space is not asked for: large, so tools write.
        return this.ok(unique, encode(StatfsOut, { blocks: 2 ** 30, bfree: 2 ** 29, bavail: 2 ** 29, files: 2 ** 24, ffree: 2 ** 23, bsize: BLOCK, namelen: 255, frsize: BLOCK }))
      case Opcode.GETXATTR:
        throw new Errno(ERRNO.ENODATA)
      case Opcode.LISTXATTR:
        return decode(GetxattrIn, body).size === 0 ? this.ok(unique, encode(GetxattrOut, { size: 0 })) : this.ok(unique)
      case Opcode.SETXATTR:
      case Opcode.REMOVEXATTR:
        throw new Errno(ERRNO.ENOTSUP)
      default:
        throw new Errno(ERRNO.ENOSYS)
    }
  }

  private init(unique: bigint, body: Uint8Array): Uint8Array {
    const kernel = decode(InitIn, body)
    if (kernel.major !== KERNEL_MAJOR) throw new Errno(ERRNO.EPROTO)
    return this.ok(
      unique,
      encode(InitOut, {
        major: KERNEL_MAJOR,
        minor: Math.min(kernel.minor, KERNEL_MINOR),
        max_readahead: Math.min(kernel.max_readahead, MAX_WRITE),
        // Never FUSE_WRITEBACK_CACHE: a write reaches the computer before write(2) returns.
        flags: (kernel.flags & INIT_FLAGS) >>> 0,
        max_background: 64,
        congestion_threshold: 48,
        max_write: MAX_WRITE,
        time_gran: 1,
        max_pages: MAX_PAGES,
      }),
    )
  }

  private batchForget(body: Uint8Array): null {
    const { count } = decode(BatchForgetIn, body)
    for (let i = 0; i < count; i++) {
      const one = decode(ForgetOne, body, BatchForgetIn.size + i * ForgetOne.size)
      this.table.forget(one.nodeid, one.nlookup)
    }
    return null
  }

  private name(body: Uint8Array, offset: number, errno = ERRNO.EINVAL): { value: string; next: number } {
    const name = cString(body, offset)
    if (!name || !validName(name.value)) throw new Errno(errno)
    return name
  }

  private async lookup(unique: bigint, parent: number, body: Uint8Array): Promise<Reply> {
    const name = this.name(body, 0, ERRNO.ENOENT).value
    const parentPath = this.pathOf(parent)
    // Unlinked: a top-level name does not exist (yet); anything deeper cannot be reached.
    if (!(await this.linked())) throw new Errno(parent === ROOT ? ERRNO.ENOENT : ERRNO.EIO)
    const st = await this.fs.lstat(join(parentPath, name))
    const node = this.table.lookUp(parent, name)
    return this.ok(unique, encode(EntryOut, this.entry(node.id, st)))
  }

  private async setattr(unique: bigint, nodeid: number, body: Uint8Array): Promise<Reply> {
    if (nodeid === ROOT) return this.ok(unique, this.attrOut(this.rootAttr()))
    const path = await this.need(nodeid)
    const set = decode(SetattrIn, body)
    let st: ComputerStat | undefined
    if (set.valid & FATTR.SIZE) st = await this.fs.truncate(path, set.size)
    if (set.valid & (FATTR.ATIME | FATTR.MTIME)) {
      const now = Date.now()
      const current = st ?? (await this.fs.lstat(path))
      const atimeMs = set.valid & FATTR.ATIME_NOW ? now : set.valid & FATTR.ATIME ? set.atime * 1000 + set.atimensec / 1e6 : current.atimeMs
      const mtimeMs = set.valid & FATTR.MTIME_NOW ? now : set.valid & FATTR.MTIME ? set.mtime * 1000 + set.mtimensec / 1e6 : current.mtimeMs
      st = await this.fs.utimes(path, atimeMs, mtimeMs)
    }
    // Mode, owner and group are not the computer's to change from here: the current attributes stand.
    st ??= await this.fs.lstat(path)
    return this.ok(unique, this.attrOut(this.attr(nodeid, st)))
  }

  private async readlink(unique: bigint, nodeid: number): Promise<Reply> {
    const target = await this.fs.readlink(await this.need(nodeid))
    // An absolute target names the computer's file, never the sandbox's own.
    return this.ok(unique, new TextEncoder().encode(target.startsWith('/') ? `${this.mountPoint}${target}` : target))
  }

  private async mkdir(unique: bigint, parent: number, body: Uint8Array): Promise<Reply> {
    const { mode, umask } = decode(MkdirIn, body)
    const name = this.name(body, MkdirIn.size).value
    const path = join(await this.need(parent), name)
    const st = await this.fs.mkdir(path, mode & ~umask & 0o7777)
    return this.ok(unique, encode(EntryOut, this.entry(this.table.lookUp(parent, name).id, st)))
  }

  private async create(unique: bigint, parent: number, body: Uint8Array): Promise<Reply> {
    const { flags, mode, umask } = decode(CreateIn, body)
    const name = this.name(body, CreateIn.size).value
    const path = join(await this.need(parent), name)
    const st = await this.fs.create(path, mode & ~umask & 0o7777, (flags & O_EXCL) !== 0)
    const node = this.table.lookUp(parent, name)
    node.opened = { size: st.size, mtimeMs: st.mtimeMs }
    const fh = this.nextFh++
    this.files.set(fh, node.id)
    return this.ok(unique, encode(EntryOut, this.entry(node.id, st)), encode(OpenOut, { fh }))
  }

  private async remove(unique: bigint, parent: number, body: Uint8Array, dir: boolean): Promise<Reply> {
    const name = this.name(body, 0, ERRNO.ENOENT).value
    const path = join(await this.need(parent), name)
    await (dir ? this.fs.rmdir(path) : this.fs.unlink(path))
    this.table.removed(parent, name)
    return this.ok(unique)
  }

  private async rename(unique: bigint, parent: number, body: Uint8Array, two: boolean): Promise<Reply> {
    const { newdir, flags } = two ? decode(Rename2In, body) : { ...decode(RenameIn, body), flags: 0 }
    // RENAME_NOREPLACE, RENAME_EXCHANGE, RENAME_WHITEOUT: the computer has no such rename.
    if (flags !== 0) throw new Errno(ERRNO.EINVAL)
    const from = this.name(body, two ? Rename2In.size : RenameIn.size)
    const to = this.name(body, from.next)
    const fromPath = join(await this.need(parent), from.value)
    const toPath = join(this.pathOf(newdir), to.value)
    await this.fs.rename(fromPath, toPath)
    this.table.moved(parent, from.value, newdir, to.value)
    return this.ok(unique)
  }

  private async open(unique: bigint, nodeid: number): Promise<Reply> {
    const st = await this.fs.lstat(await this.need(nodeid))
    if (st.type === 'dir') throw new Errno(ERRNO.EISDIR)
    const node = this.table.get(nodeid)!
    // The page cache stays only while the file is unchanged since the last open.
    const keep = node.opened?.size === st.size && node.opened.mtimeMs === st.mtimeMs
    node.opened = { size: st.size, mtimeMs: st.mtimeMs }
    const fh = this.nextFh++
    this.files.set(fh, nodeid)
    return this.ok(unique, encode(OpenOut, { fh, open_flags: keep ? FOPEN_KEEP_CACHE : 0 }))
  }

  private fileNode(fh: number): number {
    const nodeid = this.files.get(fh)
    if (nodeid === undefined) throw new Errno(ERRNO.EBADF)
    return nodeid
  }

  private async read(unique: bigint, body: Uint8Array): Promise<Reply> {
    const { fh, offset, size } = decode(ReadIn, body)
    const path = await this.need(this.fileNode(fh))
    const parts: Uint8Array[] = []
    // At most COMPUTER_LINK_MAX_IO per link request; a short answer is the end of the file.
    for (let done = 0; done < size; ) {
      const want = Math.min(size - done, COMPUTER_LINK_MAX_IO)
      const { bytes } = await this.fs.pread(path, offset + done, want)
      parts.push(bytes)
      done += bytes.byteLength
      if (bytes.byteLength < want) break
    }
    return this.ok(unique, ...parts)
  }

  private async write(unique: bigint, body: Uint8Array): Promise<Reply> {
    const { fh, offset, size } = decode(WriteIn, body)
    const data = body.subarray(WriteIn.size, WriteIn.size + size)
    const path = await this.need(this.fileNode(fh))
    let done = 0
    while (done < data.byteLength) {
      const chunk = data.subarray(done, done + COMPUTER_LINK_MAX_IO)
      const written = await this.fs.pwrite(path, offset + done, chunk)
      done += written
      if (written < chunk.byteLength) break
    }
    return this.ok(unique, encode(WriteOut, { size: done }))
  }

  private async opendir(unique: bigint, nodeid: number): Promise<Reply> {
    let entries: ListEntry[]
    if (nodeid === ROOT) {
      entries = await this.rootEntries()
    } else {
      const listed = await this.fs.readdir(await this.need(nodeid))
      entries = listed.filter((e) => validName(e.name)).map((e) => ({ name: e.name, mode: this.attr(0, e).mode, ino: e.ino, stat: e }))
    }
    // The listing is read once here: READDIR pages through it by offset.
    const fh = this.nextFh++
    this.dirs.set(fh, { nodeid, entries })
    return this.ok(unique, encode(OpenOut, { fh }))
  }

  private readdir(unique: bigint, body: Uint8Array, plus: boolean): Reply {
    const { fh, offset, size } = decode(ReadIn, body)
    const dir = this.dirs.get(fh)
    if (!dir) throw new Errno(ERRNO.EBADF)
    const parent = this.table.get(dir.nodeid)?.parent ?? ROOT
    const records: ListEntry[] = [{ name: '.', mode: S_IFDIR, ino: dir.nodeid }, { name: '..', mode: S_IFDIR, ino: parent }, ...dir.entries]
    const out = new DirBuffer(size, plus)
    // Record i resumes at offset i + 1: the kernel passes back the last `off` it consumed.
    for (let i = offset; i < records.length; i++) {
      const record = records[i]!
      const base = { ino: record.ino || i + 1, off: i + 1, type: direntType(record.mode), name: record.name }
      // `.`, `..` and the root's entries carry no node: the kernel looks them up itself.
      if (!plus || !record.stat || dir.nodeid === ROOT) {
        if (!out.add(base)) break
        continue
      }
      const node = this.table.child(dir.nodeid, record.name)
      if (!out.add({ ...base, entry: this.entry(node.id, record.stat) })) {
        this.table.dropIfUnused(node)
        break
      }
      // The kernel takes a lookup for every entry it is handed.
      node.lookups++
    }
    return this.ok(unique, out.bytes())
  }

  /** The root: the macOS roots before a hello, then what the hello maps and the computer has. */
  private async rootEntries(): Promise<ListEntry[]> {
    const hello = this.fs.hello()
    if (!hello) return MAC_ROOTS.map((name) => ({ name, mode: S_IFDIR | 0o755, ino: 0 }))
    if (this.rootListing?.hello === hello) return this.rootListing.entries
    const names = [...new Set(hello.mapPaths.map((p) => p.split('/')[1] ?? ''))].filter(validName)
    const guess = names.map((name) => ({ name, mode: S_IFDIR | 0o755, ino: 0 }))
    if (!(await this.linked())) return guess
    try {
      const found = await Promise.all(
        names.map(async (name) => {
          try {
            const stat = await this.fs.lstat(`/${name}`)
            return { name, mode: this.attr(0, stat).mode, ino: stat.ino, stat }
          } catch (err) {
            if (err instanceof ComputerFsError) return null
            throw err
          }
        }),
      )
      const entries = found.filter((e) => e !== null)
      this.rootListing = { hello, entries }
      return entries
    } catch {
      // The link dropped mid-listing: the hello's names, asked again next time.
      return guess
    }
  }
}
