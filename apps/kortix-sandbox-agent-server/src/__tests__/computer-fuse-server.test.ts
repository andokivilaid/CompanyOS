/**
 * The FUSE server, driven with synthetic kernel requests over a fake device
 * and an in-memory `ComputerFs`. Each test reads the replies as the kernel
 * would: header, errno, payload.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { COMPUTER_LINK_MAX_IO, type ComputerDirEntry, type ComputerHello, type ComputerStat } from '@kortix/api-contract/computer-link'
import { ComputerFsError, type ComputerFs } from '@/services/computer-link/computer-fs'
import {
  AttrOut,
  CreateIn,
  decode,
  Dirent,
  encode,
  EntryOut,
  ERRNO,
  ForgetIn,
  ForgetOne,
  BatchForgetIn,
  GetxattrIn,
  GetxattrOut,
  InHeader,
  InitIn,
  InitOut,
  MkdirIn,
  OpenIn,
  OpenOut,
  OutHeader,
  ReadIn,
  ReleaseIn,
  Rename2In,
  RenameIn,
  SetattrIn,
  StatfsOut,
  WriteIn,
  WriteOut,
} from '@/services/computer-link/fuse/protocol'
import { serveFuse, type FuseDevice } from '@/services/computer-link/fuse/server'

const MiB = 1024 * 1024
const ROOT = 1
const enc = new TextEncoder()
const name = (...names: string[]) => enc.encode(names.map((n) => `${n}\0`).join(''))
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}
const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

// ── an in-memory computer ───────────────────────────────────────────────────

type MemNode = { type: 'file' | 'dir' | 'symlink'; mode: number; data: Uint8Array; target?: string; mtimeMs: number; ino: number }

const MAC_HELLO: ComputerHello = {
  v: 1,
  os: 'macos',
  hostname: 'laptop',
  user: 'ada',
  home: '/Users/ada',
  mapPaths: ['/Users', '/var/folders', '/private/var/folders'],
  readOnly: false,
  clipboard: true,
  open: true,
  notify: true,
  agentVersion: '1.0.0',
}

class MemFs implements ComputerFs {
  nodes = new Map<string, MemNode>()
  helloValue: ComputerHello | null = null
  readyImpl: (waitMs: number) => Promise<boolean> = async () => true
  readyWaits: number[] = []
  preads: Array<{ path: string; offset: number; length: number }> = []
  gate = new Map<string, Promise<void>>()
  private nextIno = 100
  private listeners: Array<(hello: ComputerHello) => void> = []

  constructor() {
    this.dir('/')
  }
  dir(path: string, mode = 0o755) {
    this.nodes.set(path, { type: 'dir', mode, data: new Uint8Array(0), mtimeMs: 1_700_000_000_000, ino: this.nextIno++ })
  }
  file(path: string, data: Uint8Array | string, mode = 0o644) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data
    this.nodes.set(path, { type: 'file', mode, data: bytes, mtimeMs: 1_700_000_000_000, ino: this.nextIno++ })
  }
  symlink(path: string, target: string) {
    this.nodes.set(path, { type: 'symlink', mode: 0o777, data: new Uint8Array(0), target, mtimeMs: 1_700_000_000_000, ino: this.nextIno++ })
  }
  linkUp(hello: ComputerHello) {
    this.helloValue = hello
    for (const l of this.listeners) l(hello)
  }
  private get(path: string): MemNode {
    const node = this.nodes.get(path)
    if (!node) throw new ComputerFsError('ENOENT', `${path}: no such file`)
    return node
  }
  private stat(node: MemNode): ComputerStat {
    return { type: node.type, size: node.target?.length ?? node.data.byteLength, mode: node.mode, mtimeMs: node.mtimeMs, atimeMs: node.mtimeMs, ctimeMs: node.mtimeMs, ino: node.ino, nlink: 1 }
  }
  private parent(path: string) {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/'
    if (this.get(parent).type !== 'dir') throw new ComputerFsError('ENOTDIR', parent)
  }
  ready(waitMs: number) {
    this.readyWaits.push(waitMs)
    return this.readyImpl(waitMs)
  }
  hello() {
    return this.helloValue
  }
  async lstat(path: string) {
    return this.stat(this.get(path))
  }
  async readdir(path: string): Promise<ComputerDirEntry[]> {
    if (this.get(path).type !== 'dir') throw new ComputerFsError('ENOTDIR', path)
    const prefix = path === '/' ? '/' : `${path}/`
    return [...this.nodes.entries()]
      .filter(([p]) => p !== '/' && p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map(([p, node]) => ({ name: p.slice(prefix.length), ...this.stat(node) }))
  }
  async readlink(path: string) {
    const node = this.get(path)
    if (node.type !== 'symlink') throw new ComputerFsError('EINVAL', path)
    return node.target!
  }
  async pread(path: string, offset: number, length: number) {
    this.preads.push({ path, offset, length })
    if (length > COMPUTER_LINK_MAX_IO) throw new Error(`pread of ${length} bytes is over the link's limit`)
    await this.gate.get(path)
    if (path.endsWith('denied.txt')) throw new ComputerFsError('EACCES', 'your computer refused this path', true)
    if (path.endsWith('broken.txt')) throw new Error('link dropped mid-read')
    const node = this.get(path)
    return { bytes: node.data.slice(offset, offset + length), size: node.data.byteLength, mtimeMs: node.mtimeMs }
  }
  async pwrite(path: string, offset: number, bytes: Uint8Array) {
    const node = this.get(path)
    const next = new Uint8Array(Math.max(node.data.byteLength, offset + bytes.byteLength))
    next.set(node.data)
    next.set(bytes, offset)
    node.data = next
    node.mtimeMs += 1
    return bytes.byteLength
  }
  async create(path: string, mode: number, exclusive: boolean) {
    this.parent(path)
    if (this.nodes.has(path) && exclusive) throw new ComputerFsError('EEXIST', path)
    if (!this.nodes.has(path)) this.file(path, '', mode)
    return this.stat(this.get(path))
  }
  async truncate(path: string, size: number) {
    const node = this.get(path)
    const next = new Uint8Array(size)
    next.set(node.data.subarray(0, size))
    node.data = next
    return this.stat(node)
  }
  async utimes(path: string, _atimeMs: number, mtimeMs: number) {
    const node = this.get(path)
    node.mtimeMs = mtimeMs
    return this.stat(node)
  }
  async mkdir(path: string, mode: number) {
    this.parent(path)
    if (this.nodes.has(path)) throw new ComputerFsError('EEXIST', path)
    this.dir(path, mode)
    return this.stat(this.get(path))
  }
  async unlink(path: string) {
    if (this.get(path).type === 'dir') throw new ComputerFsError('EISDIR', path)
    this.nodes.delete(path)
  }
  async rmdir(path: string) {
    if ((await this.readdir(path)).length) throw new ComputerFsError('ENOTEMPTY', path)
    this.nodes.delete(path)
  }
  async rename(from: string, to: string) {
    this.parent(to)
    for (const [p, node] of [...this.nodes]) {
      if (p === from || p.startsWith(`${from}/`)) {
        this.nodes.delete(p)
        this.nodes.set(to + p.slice(from.length), node)
      }
    }
  }
  onHello(listener: (hello: ComputerHello) => void) {
    this.listeners.push(listener)
    return () => void (this.listeners = this.listeners.filter((l) => l !== listener))
  }
}

const BIG = new Uint8Array(3 * MiB).map((_, i) => (i * 7 + (i >> 12)) & 0xff)

function macComputer() {
  const fs = new MemFs()
  fs.dir('/Users')
  fs.dir('/Users/ada')
  fs.file('/Users/ada/notes.md', 'hello from the laptop\n')
  fs.file('/Users/ada/big.bin', BIG)
  fs.file('/Users/ada/secret.txt', 'keychain', 0)
  fs.file('/Users/ada/denied.txt', 'nope')
  fs.file('/Users/ada/broken.txt', 'half')
  fs.dir('/Users/ada/Desktop')
  fs.symlink('/Users/ada/latest', '/Users/ada/Desktop/shot.png')
  fs.symlink('/var', 'private/var')
  fs.dir('/private')
  fs.dir('/private/var')
  fs.dir('/private/var/folders')
  return fs
}

// ── a fake kernel ───────────────────────────────────────────────────────────

type Reply = { unique: bigint; error: number; payload: Uint8Array }

function kernel(fs: ComputerFs) {
  const inbox: Uint8Array[] = []
  let wake: (() => void) | null = null
  let closed = false
  const pending = new Map<bigint, (reply: Reply) => void>()
  const replies: Reply[] = []
  const bufferSizes: number[] = []
  let nextUnique = 2n

  const device: FuseDevice = {
    async read(buffer) {
      bufferSizes.push(buffer.byteLength)
      while (!inbox.length) {
        if (closed) throw Object.assign(new Error('ENODEV'), { code: 'ENODEV' })
        await new Promise<void>((r) => (wake = r))
      }
      const next = inbox.shift()!
      buffer.set(next)
      return next.byteLength
    },
    write(bytes) {
      const header = decode(OutHeader, bytes)
      expect(header.len).toBe(bytes.byteLength)
      const reply = { unique: header.unique, error: header.error === 0 ? 0 : -header.error, payload: bytes.slice(16) }
      replies.push(reply)
      pending.get(header.unique)?.(reply)
      pending.delete(header.unique)
    },
  }
  const server = serveFuse(fs, device, { uid: 4321, gid: 8765, mountPoint: '/computer' })

  function send(opcode: number, nodeid: number, body: Uint8Array = new Uint8Array(0)) {
    const unique = nextUnique
    nextUnique += 2n
    const header = encode(InHeader, { len: 40 + body.byteLength, opcode, unique, nodeid, uid: 4321, gid: 8765, pid: 99 })
    const reply = new Promise<Reply>((resolve) => pending.set(unique, resolve))
    inbox.push(concat(header, body))
    wake?.()
    return { unique, reply }
  }
  const call = (opcode: number, nodeid: number, body?: Uint8Array) => send(opcode, nodeid, body).reply

  return {
    send,
    call,
    replies,
    bufferSizes,
    server,
    close() {
      closed = true
      wake?.()
    },
    async init() {
      return call(26, 0, encode(InitIn, { major: 7, minor: 39, max_readahead: 128 * 1024, flags: 0xffff_ffff }))
    },
    async lookup(parent: number, entry: string) {
      const r = await call(1, parent, name(entry))
      return { error: r.error, entry: r.error ? null : decode(EntryOut, r.payload) }
    },
    async open(nodeid: number, flags = 0) {
      const r = await call(14, nodeid, encode(OpenIn, { flags }))
      return { error: r.error, open: r.error ? null : decode(OpenOut, r.payload) }
    },
    read(nodeid: number, fh: number, offset: number, size: number) {
      return call(15, nodeid, encode(ReadIn, { fh, offset, size }))
    },
  }
}

type Kernel = ReturnType<typeof kernel>
let active: Kernel | null = null
function start(fs: ComputerFs) {
  active = kernel(fs)
  return active
}
afterEach(async () => {
  active?.close()
  await active?.server.done
  active = null
})

const decodeEntry = (payload: Uint8Array, at: number) => decode(EntryOut, payload, at)

function parseDirents(payload: Uint8Array, plus: boolean) {
  const out: Array<{ name: string; off: number; type: number; ino: number; entry: ReturnType<typeof decodeEntry> | null }> = []
  let at = 0
  while (at < payload.byteLength) {
    const entry = plus ? decodeEntry(payload, at) : null
    const direntAt = at + (plus ? 128 : 0)
    const d = decode(Dirent, payload, direntAt)
    const entryName = new TextDecoder().decode(payload.subarray(direntAt + 24, direntAt + 24 + d.namelen))
    out.push({ name: entryName, off: d.off, type: d.type, ino: d.ino, entry })
    at = (direntAt + 24 + d.namelen + 7) & ~7
  }
  return out
}

async function listDir(k: Kernel, nodeid: number, plus: boolean, size = 64 * 1024) {
  const opened = await k.call(27, nodeid, encode(OpenIn, {}))
  expect(opened.error).toBe(0)
  const fh = decode(OpenOut, opened.payload).fh
  const all: ReturnType<typeof parseDirents> = []
  let offset = 0
  for (;;) {
    const page = await k.call(plus ? 44 : 28, nodeid, encode(ReadIn, { fh, offset, size }))
    expect(page.error).toBe(0)
    const entries = parseDirents(page.payload, plus)
    if (!entries.length) break
    all.push(...entries)
    offset = entries.at(-1)!.off
  }
  await k.call(29, nodeid, encode(ReleaseIn, { fh }))
  return all
}

async function walk(k: Kernel, path: string) {
  let nodeid = ROOT
  for (const part of path.split('/').filter(Boolean)) {
    const r = await k.lookup(nodeid, part)
    expect({ part, error: r.error }).toEqual({ part, error: 0 })
    nodeid = r.entry!.nodeid
  }
  return nodeid
}

// ── tests ───────────────────────────────────────────────────────────────────

describe('INIT', () => {
  test('negotiates 1 MiB writes and reads, readdirplus, parallel dirops, no writeback cache', async () => {
    const k = start(macComputer())
    const r = await k.init()
    expect(r.error).toBe(0)
    const init = decode(InitOut, r.payload)
    expect(init).toMatchObject({ major: 7, minor: 31, max_write: MiB, max_pages: 256, max_readahead: 128 * 1024 })
    const want = (1 << 0) | (1 << 5) | (1 << 13) | (1 << 14) | (1 << 18) | (1 << 22)
    expect(init.flags).toBe(want)
    expect(init.flags & (1 << 16)).toBe(0)
    expect(Math.min(...k.bufferSizes)).toBeGreaterThanOrEqual(MiB + 4096)
  })

  test('offers only what the kernel offers', async () => {
    const k = start(macComputer())
    const r = await k.call(26, 0, encode(InitIn, { major: 7, minor: 39, max_readahead: 4 * MiB, flags: (1 << 0) | (1 << 16) }))
    expect(decode(InitOut, r.payload)).toMatchObject({ flags: 1 << 0, max_readahead: MiB })
  })
})

describe('the root', () => {
  test('before any hello it lists the macOS roots, without asking the computer', async () => {
    const fs = macComputer()
    fs.readyImpl = () => new Promise(() => {})
    const k = start(fs)
    await k.init()
    const attr = await k.call(3, ROOT)
    expect(attr.error).toBe(0)
    expect(decode(AttrOut, attr.payload).attr.mode).toBe(0o040755)
    const names = (await listDir(k, ROOT, false)).map((e) => e.name)
    expect(names).toEqual(['.', '..', 'Users', 'private', 'var'])
    expect(fs.readyWaits).toEqual([])
  })

  test('after a macOS hello it lists the first components of mapPaths that exist on the computer', async () => {
    const fs = macComputer()
    fs.linkUp({ ...MAC_HELLO, mapPaths: [...MAC_HELLO.mapPaths, '/Volumes/missing'] })
    const k = start(fs)
    await k.init()
    const entries = await listDir(k, ROOT, true)
    expect(entries.map((e) => e.name)).toEqual(['.', '..', 'Users', 'var', 'private'])
    expect(entries.find((e) => e.name === 'var')!.type).toBe(10) // DT_LNK: macOS /var → private/var
    // The root's entries carry no node: the kernel looks each one up.
    expect(entries.every((e) => e.entry!.nodeid === 0)).toBe(true)
  })

  test("after a Linux hello it lists the home folder's first component only", async () => {
    const fs = new MemFs()
    fs.dir('/home')
    fs.dir('/home/ada')
    fs.dir('/etc')
    fs.linkUp({ ...MAC_HELLO, os: 'linux', home: '/home/ada', mapPaths: ['/home/ada'] })
    const k = start(fs)
    await k.init()
    expect((await listDir(k, ROOT, false)).map((e) => e.name)).toEqual(['.', '..', 'home'])
  })
})

describe('reading a file', () => {
  test('LOOKUP → GETATTR → OPEN → READ across chunk boundaries → RELEASE', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const users = await k.lookup(ROOT, 'Users')
    expect(users.entry).toMatchObject({ entry_valid: 1, attr_valid: 1, attr: { mode: 0o040755, uid: 4321, gid: 8765 } })
    expect(fs.readyWaits).toEqual([10_000])
    const ada = await k.lookup(users.entry!.nodeid, 'ada')
    const big = await k.lookup(ada.entry!.nodeid, 'big.bin')
    const nodeid = big.entry!.nodeid
    expect(big.entry!.attr).toMatchObject({ ino: nodeid, size: 3 * MiB, mode: 0o100644, nlink: 1, uid: 4321, gid: 8765, blocks: 6144, mtime: 1_700_000_000 })

    const attr = await k.call(3, nodeid)
    expect(decode(AttrOut, attr.payload)).toMatchObject({ attr_valid: 1, attr: { size: 3 * MiB, mode: 0o100644 } })

    const { open } = await k.open(nodeid)
    const fh = open!.fh
    // An unaligned 1 MiB read across the 2 MiB boundary.
    const middle = await k.read(nodeid, fh, 1.5 * MiB, MiB)
    expect(Buffer.from(middle.payload).equals(Buffer.from(BIG.subarray(1.5 * MiB, 2.5 * MiB)))).toBe(true)
    // A read larger than one link request is split into requests of at most COMPUTER_LINK_MAX_IO.
    fs.preads.length = 0
    const twoMiB = await k.read(nodeid, fh, 0.5 * MiB, 2 * MiB)
    expect(Buffer.from(twoMiB.payload).equals(Buffer.from(BIG.subarray(0.5 * MiB, 2.5 * MiB)))).toBe(true)
    expect(fs.preads.map((p) => [p.offset, p.length])).toEqual([[0.5 * MiB, MiB], [1.5 * MiB, MiB]])
    // Fewer bytes at the end of the file, none past it.
    expect((await k.read(nodeid, fh, 3 * MiB - 100, MiB)).payload.byteLength).toBe(100)
    expect((await k.read(nodeid, fh, 3 * MiB, MiB)).payload.byteLength).toBe(0)

    expect((await k.call(25, nodeid, encode(ReleaseIn, { fh }))).error).toBe(0) // FLUSH
    expect((await k.call(18, nodeid, encode(ReleaseIn, { fh }))).error).toBe(0) // RELEASE
    expect((await k.read(nodeid, fh, 0, 10)).error).toBe(ERRNO.EBADF)
  })

  test('OPEN keeps the page cache only while size and mtime are unchanged since the last open', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const nodeid = await walk(k, '/Users/ada/notes.md')
    const KEEP_CACHE = 1 << 1
    expect((await k.open(nodeid)).open!.open_flags & KEEP_CACHE).toBe(0)
    expect((await k.open(nodeid)).open!.open_flags & KEEP_CACHE).toBe(KEEP_CACHE)
    fs.nodes.get('/Users/ada/notes.md')!.mtimeMs += 5_000
    expect((await k.open(nodeid)).open!.open_flags & KEEP_CACHE).toBe(0)
    expect((await k.open(nodeid)).open!.open_flags & KEEP_CACHE).toBe(KEEP_CACHE)
  })

  test('a protected entry shows mode 0; a refused read is EACCES; any other failure is EIO', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const secret = await k.lookup(await walk(k, '/Users/ada'), 'secret.txt')
    expect(secret.entry!.attr.mode).toBe(0o100000)
    for (const [file, errno] of [['denied.txt', ERRNO.EACCES], ['broken.txt', ERRNO.EIO]] as const) {
      const nodeid = await walk(k, `/Users/ada/${file}`)
      const fh = (await k.open(nodeid)).open!.fh
      expect({ file, error: (await k.read(nodeid, fh, 0, 4096)).error }).toEqual({ file, error: errno })
    }
  })

  test('READLINK maps an absolute target into the mount and keeps a relative one', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const latest = await walk(k, '/Users/ada/latest')
    expect(new TextDecoder().decode((await k.call(5, latest)).payload)).toBe('/computer/Users/ada/Desktop/shot.png')
    const v = await walk(k, '/var')
    expect(new TextDecoder().decode((await k.call(5, v)).payload)).toBe('private/var')
  })
})

describe('listing a directory', () => {
  test('READDIRPLUS pages by offset and resumes; entries carry attributes and count as lookups', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const ada = await walk(k, '/Users/ada')
    // Room for 3 records of up to 160 bytes per page.
    const entries = await listDir(k, ada, true, 3 * 160 + 8)
    expect(entries.map((e) => e.name)).toEqual(['.', '..', 'notes.md', 'big.bin', 'secret.txt', 'denied.txt', 'broken.txt', 'Desktop', 'latest'])
    expect(entries.map((e) => e.off)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(entries.slice(0, 2).every((e) => e.entry!.nodeid === 0)).toBe(true)
    const big = entries.find((e) => e.name === 'big.bin')!
    expect(big.entry!.attr).toMatchObject({ size: 3 * MiB, mode: 0o100644, uid: 4321 })
    expect(entries.find((e) => e.name === 'secret.txt')!.entry!.attr.mode).toBe(0o100000)
    expect(entries.find((e) => e.name === 'Desktop')!.type).toBe(4)
    expect(entries.find((e) => e.name === 'latest')!.type).toBe(10)
    // The same node answers a later LOOKUP of that name.
    expect((await k.lookup(ada, 'big.bin')).entry!.nodeid).toBe(big.entry!.nodeid)
    // Plain READDIR pages the same listing: 3 records of 32 bytes per page.
    const plain = await listDir(k, ada, false, 3 * 32)
    expect(plain.map((e) => e.name)).toEqual(entries.map((e) => e.name))
    expect(plain.map((e) => e.off)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  })
})

describe('writing', () => {
  test('CREATE + WRITE + SETATTR(size) + SETATTR(mtime)', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const ada = await walk(k, '/Users/ada')
    const created = await k.call(35, ada, concat(encode(CreateIn, { flags: 0o1101, mode: 0o100666, umask: 0o022 }), name('new.txt')))
    expect(created.error).toBe(0)
    const entry = decode(EntryOut, created.payload)
    const open = decode(OpenOut, created.payload, 128)
    expect(entry.attr.mode).toBe(0o100644)
    expect(fs.nodes.get('/Users/ada/new.txt')!.mode).toBe(0o644)

    const data = enc.encode('hello world')
    const wrote = await k.call(16, entry.nodeid, concat(encode(WriteIn, { fh: open.fh, offset: 0, size: data.byteLength }), data))
    expect(decode(WriteOut, wrote.payload).size).toBe(11)
    expect(new TextDecoder().decode(fs.nodes.get('/Users/ada/new.txt')!.data)).toBe('hello world')

    const truncated = await k.call(4, entry.nodeid, encode(SetattrIn, { valid: 1 << 3, size: 5 }))
    expect(decode(AttrOut, truncated.payload).attr.size).toBe(5)
    expect(new TextDecoder().decode(fs.nodes.get('/Users/ada/new.txt')!.data)).toBe('hello')

    const touched = await k.call(4, entry.nodeid, encode(SetattrIn, { valid: (1 << 4) | (1 << 5), atime: 1_800_000_000, mtime: 1_800_000_001, mtimensec: 500_000_000 }))
    expect(decode(AttrOut, touched.payload).attr).toMatchObject({ mtime: 1_800_000_001, mtimensec: 500_000_000 })
    expect(fs.nodes.get('/Users/ada/new.txt')!.mtimeMs).toBe(1_800_000_001_500)

    // chmod/chown are accepted and change nothing.
    const chmod = await k.call(4, entry.nodeid, encode(SetattrIn, { valid: 1 << 0, mode: 0o100600 }))
    expect(decode(AttrOut, chmod.payload).attr.mode).toBe(0o100644)
  })

  test('MKDIR, RENAME into another directory, RENAME2 with flags is EINVAL, UNLINK, RMDIR', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const ada = await walk(k, '/Users/ada')
    const made = await k.call(9, ada, concat(encode(MkdirIn, { mode: 0o777, umask: 0o022 }), name('drafts')))
    expect(decode(EntryOut, made.payload).attr.mode).toBe(0o040755)
    const drafts = decode(EntryOut, made.payload).nodeid

    const notes = (await k.lookup(ada, 'notes.md')).entry!.nodeid
    expect((await k.call(45, ada, concat(encode(Rename2In, { newdir: drafts, flags: 1 }), name('notes.md', 'n.md')))).error).toBe(ERRNO.EINVAL)
    expect(fs.nodes.has('/Users/ada/notes.md')).toBe(true)
    expect((await k.call(45, ada, concat(encode(Rename2In, { newdir: drafts, flags: 0 }), name('notes.md', 'n.md')))).error).toBe(0)
    expect(fs.nodes.has('/Users/ada/drafts/n.md')).toBe(true)
    // The renamed node follows its file.
    expect(decode(AttrOut, (await k.call(3, notes)).payload).attr.size).toBe(22)
    expect((await k.call(12, drafts, concat(encode(RenameIn, { newdir: ada }), name('n.md', 'back.md')))).error).toBe(0)
    expect(fs.nodes.has('/Users/ada/back.md')).toBe(true)

    expect((await k.call(11, ada, name('Desktop'))).error).toBe(0)
    expect((await k.call(10, ada, name('back.md'))).error).toBe(0)
    expect((await k.call(10, ada, name('back.md'))).error).toBe(ERRNO.ENOENT)
    expect((await k.call(11, ada, name('drafts'))).error).toBe(0)
    expect(fs.nodes.has('/Users/ada/drafts')).toBe(false)
  })
})

describe('the node table', () => {
  test('FORGET and BATCH_FORGET drop a node once its lookups reach zero', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const ada = await walk(k, '/Users/ada')
    const first = (await k.lookup(ada, 'notes.md')).entry!.nodeid
    expect((await k.lookup(ada, 'notes.md')).entry!.nodeid).toBe(first)
    expect((await k.lookup(ada, 'big.bin')).error).toBe(0)
    const big = (await k.lookup(ada, 'big.bin')).entry!.nodeid

    const forgets = [k.send(2, first, encode(ForgetIn, { nlookup: 1 })).unique]
    expect((await k.call(3, first)).error).toBe(0)
    forgets.push(k.send(2, first, encode(ForgetIn, { nlookup: 1 })).unique)
    expect((await k.call(3, first)).error).toBe(ERRNO.ENOENT)
    // A new lookup gets a new node.
    expect((await k.lookup(ada, 'notes.md')).entry!.nodeid).not.toBe(first)

    forgets.push(k.send(42, 0, concat(encode(BatchForgetIn, { count: 1 }), encode(ForgetOne, { nodeid: big, nlookup: 2 }))).unique)
    expect((await k.call(3, big)).error).toBe(ERRNO.ENOENT)
    // FORGET and BATCH_FORGET have no reply.
    expect(k.replies.filter((r) => forgets.includes(r.unique))).toEqual([])
  })
})

describe('linking', () => {
  test('a slow ready is awaited before the first lookup', async () => {
    const fs = macComputer()
    fs.readyImpl = async () => {
      await Bun.sleep(150)
      fs.linkUp(MAC_HELLO)
      return true
    }
    const k = start(fs)
    await k.init()
    const started = Date.now()
    expect((await k.lookup(ROOT, 'Users')).error).toBe(0)
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
  })

  test('unlinked within the wait: ENOENT for a top-level lookup, EIO for everything else', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const ada = await walk(k, '/Users/ada')
    const notes = (await k.lookup(ada, 'notes.md')).entry!.nodeid
    fs.readyImpl = async () => {
      await Bun.sleep(50)
      return false
    }
    const started = Date.now()
    const results = await Promise.all([
      k.lookup(ROOT, 'Library').then((r) => r.error),
      k.lookup(ada, 'Documents').then((r) => r.error),
      k.call(3, notes).then((r) => r.error),
      k.open(notes).then((r) => r.error),
      k.call(27, ada, encode(OpenIn, {})).then((r) => r.error),
      k.call(10, ada, name('notes.md')).then((r) => r.error),
    ])
    expect(results).toEqual([ERRNO.ENOENT, ERRNO.EIO, ERRNO.EIO, ERRNO.EIO, ERRNO.EIO, ERRNO.EIO])
    expect(Date.now() - started).toBeLessThan(1_000)
    // The root answers without the computer.
    expect((await k.call(3, ROOT)).error).toBe(0)
  })
})

describe('concurrency', () => {
  test('two slow reads in flight answer out of order, each with its own unique', async () => {
    const fs = macComputer()
    const k = start(fs)
    await k.init()
    const notes = await walk(k, '/Users/ada/notes.md')
    const big = await walk(k, '/Users/ada/big.bin')
    const notesFh = (await k.open(notes)).open!.fh
    const bigFh = (await k.open(big)).open!.fh
    const slow = deferred()
    fs.gate.set('/Users/ada/big.bin', slow.promise)

    const first = k.send(15, big, encode(ReadIn, { fh: bigFh, offset: 0, size: 4096 }))
    const second = k.send(15, notes, encode(ReadIn, { fh: notesFh, offset: 0, size: 4096 }))
    const secondReply = await second.reply
    expect(new TextDecoder().decode(secondReply.payload)).toBe('hello from the laptop\n')
    slow.resolve()
    const firstReply = await first.reply
    expect(Buffer.from(firstReply.payload).equals(Buffer.from(BIG.subarray(0, 4096)))).toBe(true)
    const order = k.replies.map((r) => r.unique)
    expect(order.indexOf(second.unique)).toBeLessThan(order.indexOf(first.unique))
    expect(firstReply.unique).toBe(first.unique)
    expect(secondReply.unique).toBe(second.unique)
  })
})

describe('answers that need no computer', () => {
  test('STATFS, ACCESS, xattrs, INTERRUPT, an unknown opcode', async () => {
    const fs = macComputer()
    fs.readyImpl = () => new Promise(() => {})
    const k = start(fs)
    await k.init()
    const statfs = decode(StatfsOut, (await k.call(17, ROOT)).payload)
    expect(statfs.bsize).toBe(4096)
    expect(statfs.bavail).toBeGreaterThan(2 ** 28)
    expect((await k.call(34, ROOT, new Uint8Array(8))).error).toBe(0)
    expect((await k.call(22, ROOT, concat(encode(GetxattrIn, { size: 0 }), name('user.x')))).error).toBe(ERRNO.ENODATA)
    const list = await k.call(23, ROOT, encode(GetxattrIn, { size: 0 }))
    expect(decode(GetxattrOut, list.payload).size).toBe(0)
    expect((await k.call(23, ROOT, encode(GetxattrIn, { size: 4096 }))).payload.byteLength).toBe(0)
    expect((await k.call(21, ROOT, new Uint8Array(24))).error).toBe(ERRNO.ENOTSUP)
    expect((await k.call(24, ROOT, name('user.x'))).error).toBe(ERRNO.ENOTSUP)
    expect((await k.call(6, ROOT, name('link', 'target'))).error).toBe(ERRNO.ENOSYS) // SYMLINK
    const interrupt = k.send(36, 0, new Uint8Array(8))
    await k.call(17, ROOT)
    expect(k.replies.some((r) => r.unique === interrupt.unique)).toBe(false)
  })
})
