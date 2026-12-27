/**
 * The `/computer` mount for real: a kernel FUSE mount at a temp mount point,
 * served from an in-memory `ComputerFs`, driven by ordinary programs (`ls`,
 * `cat`, `head`, `printf >`, `mv`, `stat`). Needs `/dev/fuse` and passwordless
 * `sudo`, as in a Kortix sandbox; skipped with the reason where either is missing.
 *
 * Every program runs as a child process: this process serves the mount, so it
 * never touches the mount itself.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ComputerDirEntry, ComputerHello, ComputerStat } from '@kortix/api-contract/computer-link'
import { ComputerFsError, type ComputerFs } from '@/services/computer-link/computer-fs'
import { mapComputerPaths, mountComputer, type ComputerMount } from '@/services/computer-link/mount'

const MiB = 1024 * 1024
const enc = new TextEncoder()

const unavailable = !existsSync('/dev/fuse')
  ? 'this machine has no /dev/fuse'
  : Bun.spawnSync(['sudo', '-n', 'true']).exitCode !== 0
    ? 'sudo -n true fails: no passwordless sudo'
    : null
if (unavailable) console.warn(`computer-fuse-mount.test.ts skipped: ${unavailable}`)

// ── an in-memory computer (the same shape as the server test's) ─────────────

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
  private nextIno = 100
  private listeners: Array<(hello: ComputerHello) => void> = []

  constructor() {
    this.dir('/')
  }
  dir(path: string, mode = 0o755) {
    this.nodes.set(path, { type: 'dir', mode, data: new Uint8Array(0), mtimeMs: Date.now(), ino: this.nextIno++ })
  }
  file(path: string, data: Uint8Array | string, mode = 0o644) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data
    this.nodes.set(path, { type: 'file', mode, data: bytes, mtimeMs: Date.now(), ino: this.nextIno++ })
  }
  symlink(path: string, target: string) {
    this.nodes.set(path, { type: 'symlink', mode: 0o777, data: new Uint8Array(0), target, mtimeMs: Date.now(), ino: this.nextIno++ })
  }
  text(path: string) {
    return new TextDecoder().decode(this.get(path).data)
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
    const node = this.get(path)
    return { bytes: node.data.slice(offset, offset + length), size: node.data.byteLength, mtimeMs: node.mtimeMs }
  }
  async pwrite(path: string, offset: number, bytes: Uint8Array) {
    const node = this.get(path)
    const next = new Uint8Array(Math.max(node.data.byteLength, offset + bytes.byteLength))
    next.set(node.data)
    next.set(bytes, offset)
    node.data = next
    node.mtimeMs = Date.now()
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
    node.mtimeMs = Date.now()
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

// ── the rig ─────────────────────────────────────────────────────────────────

const root = mkdtempSync(join(tmpdir(), 'kortix-computer-fuse-'))
const mnt = join(root, 'mnt')
const out = join(root, 'out')
const BIG = new Uint8Array(3 * MiB).map((_, i) => (i * 7 + (i >> 12)) & 0xff)
const uid = process.getuid!()
const gid = process.getgid!()

const mountedAt = (path: string) => readFileSync('/proc/mounts', 'utf8').split('\n').some((line) => line.split(' ')[1] === path)

async function sh(script: string) {
  const proc = Bun.spawn(['bash', '-c', script], { cwd: root, env: { ...process.env, LC_ALL: 'C' }, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code }
}

afterAll(async () => {
  if (unavailable) return
  if (mountedAt(mnt)) Bun.spawnSync(['sudo', '-n', 'umount', '-l', mnt])
  // Root owns the mount point and the mapped links: remove them as root, never across a mount.
  Bun.spawnSync(['sudo', '-n', 'rm', '-rf', '--one-file-system', root])
})

describe.skipIf(!!unavailable)('a real /computer mount', () => {
  const fs = new MemFs()
  let mount: ComputerMount

  beforeAll(async () => {
    mkdirSync(out)
    fs.dir('/Users')
    fs.dir('/Users/ada')
    fs.file('/Users/ada/notes.md', 'hello from the laptop\n')
    fs.file('/Users/ada/big.bin', BIG)
    fs.file('/Users/ada/secret.txt', 'keychain', 0)
    fs.symlink('/var', 'private/var')
    fs.dir('/private')
    fs.dir('/private/var')
    fs.dir('/private/var/folders')
    const result = await mountComputer(fs, { mountPoint: mnt, uid, gid })
    if ('failed' in result) throw new Error(`mount failed: ${result.failed}`)
    mount = result
  })

  afterAll(async () => {
    await mount?.stop()
  })

  test('the kernel lists it in /proc/mounts as fuse.kortix-computer', () => {
    const line = readFileSync('/proc/mounts', 'utf8').split('\n').find((l) => l.split(' ')[1] === mnt)
    expect(line?.split(' ')[2]).toBe('fuse.kortix-computer')
    expect(line).toContain('allow_other')
    expect(line).toContain('default_permissions')
    expect(line).toContain(`user_id=${uid}`)
  })

  test('before a hello, ls shows the macOS roots; after it, what the computer has', async () => {
    expect((await sh(`ls ${mnt}`)).stdout.split('\n').filter(Boolean)).toEqual(['Users', 'private', 'var'])
    fs.linkUp(MAC_HELLO)
    expect((await sh(`ls ${mnt}`)).stdout.split('\n').filter(Boolean)).toEqual(['Users', 'private', 'var'])
    expect((await sh(`ls ${mnt}/Users/ada`)).stdout.split('\n').filter(Boolean)).toEqual(['big.bin', 'notes.md', 'secret.txt'])
  })

  test('cat of a 3 MiB file is byte for byte; head -c reads part of it', async () => {
    const cat = await sh(`cat ${mnt}/Users/ada/big.bin > ${out}/big.bin`)
    expect(cat).toMatchObject({ code: 0, stderr: '' })
    expect(Buffer.from(readFileSync(join(out, 'big.bin'))).equals(Buffer.from(BIG))).toBe(true)
    const head = await sh(`head -c 100000 ${mnt}/Users/ada/big.bin > ${out}/head.bin`)
    expect(head.code).toBe(0)
    expect(Buffer.from(readFileSync(join(out, 'head.bin'))).equals(Buffer.from(BIG.subarray(0, 100000)))).toBe(true)
  })

  test('printf > file writes to the computer; mkdir, mv, rm, rmdir change the computer', async () => {
    expect((await sh(`printf 'written in the sandbox\\n' > ${mnt}/Users/ada/new.txt`)).code).toBe(0)
    expect(fs.text('/Users/ada/new.txt')).toBe('written in the sandbox\n')
    expect((await sh(`cat ${mnt}/Users/ada/new.txt`)).stdout).toBe('written in the sandbox\n')
    // Overwriting a longer file truncates it first (O_TRUNC arrives as SETATTR size 0).
    expect((await sh(`printf 'short\\n' > ${mnt}/Users/ada/new.txt`)).code).toBe(0)
    expect(fs.text('/Users/ada/new.txt')).toBe('short\n')
    expect((await sh(`cat ${mnt}/Users/ada/new.txt`)).stdout).toBe('short\n')
    expect((await sh(`printf ' and more\\n' >> ${mnt}/Users/ada/new.txt`)).code).toBe(0)
    expect(fs.text('/Users/ada/new.txt')).toBe('short\n and more\n')

    expect((await sh(`mkdir ${mnt}/Users/ada/drafts && mv ${mnt}/Users/ada/new.txt ${mnt}/Users/ada/drafts/moved.txt`)).code).toBe(0)
    expect(fs.nodes.get('/Users/ada/drafts')?.type).toBe('dir')
    expect(fs.text('/Users/ada/drafts/moved.txt')).toBe('short\n and more\n')
    expect(fs.nodes.has('/Users/ada/new.txt')).toBe(false)

    expect((await sh(`rm ${mnt}/Users/ada/drafts/moved.txt && rmdir ${mnt}/Users/ada/drafts`)).code).toBe(0)
    expect(fs.nodes.has('/Users/ada/drafts/moved.txt')).toBe(false)
    expect(fs.nodes.has('/Users/ada/drafts')).toBe(false)
  })

  test("stat shows the mount's owner and the computer's permission bits", async () => {
    expect((await sh(`stat -c '%u %g %a %F' ${mnt}/Users/ada/notes.md`)).stdout.trim()).toBe(`${uid} ${gid} 644 regular file`)
    expect((await sh(`stat -c '%u %a %F' ${mnt}/Users/ada`)).stdout.trim()).toBe(`${uid} 755 directory`)
    expect((await sh(`readlink ${mnt}/var`)).stdout.trim()).toBe('private/var')
  })

  test('a protected entry is unreadable (EACCES)', async () => {
    const cat = await sh(`cat ${mnt}/Users/ada/secret.txt`)
    expect(cat.code).toBe(1)
    expect(cat.stderr).toContain('Permission denied')
  })

  test('unlinked: a top-level lookup is ENOENT within the wait', async () => {
    fs.readyImpl = async () => {
      await Bun.sleep(100)
      return false
    }
    const started = Date.now()
    const st = await sh(`stat ${mnt}/Library`)
    expect(st.code).toBe(1)
    expect(st.stderr).toContain('No such file or directory')
    expect(Date.now() - started).toBeLessThan(5_000)
    fs.readyImpl = async () => true
  })

  test('stop() unmounts', async () => {
    await mount.stop()
    expect(mountedAt(mnt)).toBe(false)
  })
})

describe.skipIf(!!unavailable)('mapComputerPaths', () => {
  test('a missing path becomes a root-owned link into the mount; nothing that exists is touched', async () => {
    const base = join(root, 'map')
    const mountPoint = join(root, 'not-mounted')
    mkdirSync(join(base, 'existing'), { recursive: true })
    symlinkSync(join(base, 'existing'), join(base, 'linked'))
    const missing = join(base, 'deeper', 'missing')
    const paths = [
      join(base, 'existing'),
      missing,
      join(base, 'linked', 'inside'),
      'Users/relative',
      '/etc/kortix-computer-probe',
      '/workspace/x',
      '/proc/x',
      `${process.env.HOME}/Desktop`,
      '/home/kortix',
      `${mountPoint}/loop`,
    ]
    const first = await mapComputerPaths(paths, mountPoint)
    expect(first.mapped).toEqual([missing])
    expect(first.skipped.map((s) => s.path)).toEqual(paths.filter((p) => p !== missing))
    for (const s of first.skipped) expect(s.reason.length).toBeGreaterThan(0)
    expect(readlinkSync(missing)).toBe(`${mountPoint}${missing}`)
    expect(lstatSync(dirname(missing)).uid).toBe(0)
    expect(lstatSync(missing).uid).toBe(0)
    // The existing directory is untouched.
    expect(lstatSync(join(base, 'existing')).isDirectory()).toBe(true)
    expect(existsSync(join(base, 'existing', 'inside'))).toBe(false)

    // Idempotent: an already-correct link counts as mapped.
    const second = await mapComputerPaths([missing], mountPoint)
    expect(second).toEqual({ mapped: [missing], skipped: [] })
    // A link to elsewhere is never replaced.
    const other = await mapComputerPaths([missing], join(root, 'elsewhere'))
    expect(other.mapped).toEqual([])
    expect(other.skipped[0]!.path).toBe(missing)
    expect(readlinkSync(missing)).toBe(`${mountPoint}${missing}`)
  })
})
