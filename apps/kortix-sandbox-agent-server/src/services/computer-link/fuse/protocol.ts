/**
 * The Linux FUSE kernel protocol in TypeScript: no libfuse, no native addon.
 *
 * Each struct is a field list in the exact order of `<linux/fuse.h>` (7.31 and
 * later; pinned against the 7.45 header). Every struct there is packed by
 * hand with explicit padding, so laying the fields out one after another,
 * little-endian, gives the C layout. One list both decodes and encodes.
 */
import type { ComputerErrorCode } from '@kortix/api-contract/computer-link'

// ── structs ─────────────────────────────────────────────────────────────────

/** `u64` decodes to a number (offsets, ids, sizes stay far below 2^53); `u64big` to a bigint. */
type Scalar = 'u16' | 'u32' | 'i32' | 'u64' | 'u64big'
/** A field: a scalar, a nested struct, or a number of padding bytes (not decoded). */
type Field = readonly [string, Scalar | number | Struct]

export interface Struct<F extends readonly Field[] = readonly Field[]> {
  readonly fields: F
  readonly size: number
}

type ValueOf<K> = K extends 'u64big' ? bigint : K extends Scalar ? number : K extends Struct<infer G> ? Values<G> : never
type InputOf<K> = K extends Struct<infer G> ? Input<G> : ValueOf<K>
export type Values<F extends readonly Field[]> = { [E in F[number] as E[1] extends number ? never : E[0]]: ValueOf<E[1]> }
/** What `encode` takes: every field optional, missing ones are zero. */
export type Input<F extends readonly Field[]> = { [E in F[number] as E[1] extends number ? never : E[0]]?: InputOf<E[1]> }

const SCALAR_SIZE: Record<Scalar, number> = { u16: 2, u32: 4, i32: 4, u64: 8, u64big: 8 }

const fieldSize = (kind: Field[1]) => (typeof kind === 'number' ? kind : typeof kind === 'string' ? SCALAR_SIZE[kind] : kind.size)

function struct<const F extends readonly Field[]>(fields: F): Struct<F> {
  return { fields, size: fields.reduce((n, [, kind]) => n + fieldSize(kind), 0) }
}

/** Reads `s` at `offset`. Bytes past the end read as zero (an older kernel sends a shorter `fuse_init_in`). */
export function decode<F extends readonly Field[]>(s: Struct<F>, bytes: Uint8Array, offset = 0): Values<F> {
  let source = bytes.subarray(offset, offset + s.size)
  if (source.byteLength < s.size) {
    const padded = new Uint8Array(s.size)
    padded.set(source)
    source = padded
  }
  return read(s, new DataView(source.buffer, source.byteOffset, s.size), 0) as Values<F>
}

function read(s: Struct, view: DataView, at: number): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, kind] of s.fields) {
    if (typeof kind === 'number') {
      at += kind
      continue
    }
    if (typeof kind === 'object') out[name] = read(kind, view, at)
    else if (kind === 'u16') out[name] = view.getUint16(at, true)
    else if (kind === 'u32') out[name] = view.getUint32(at, true)
    else if (kind === 'i32') out[name] = view.getInt32(at, true)
    else if (kind === 'u64') out[name] = Number(view.getBigUint64(at, true))
    else out[name] = view.getBigUint64(at, true)
    at += fieldSize(kind)
  }
  return out
}

/** Writes `s` into `out` at `offset` (a new buffer of `s.size` when none is given). */
export function encode<F extends readonly Field[]>(s: Struct<F>, values: Input<F>, out: Uint8Array = new Uint8Array(s.size), offset = 0): Uint8Array {
  write(s, values as Record<string, unknown>, new DataView(out.buffer, out.byteOffset, out.byteLength), offset)
  return out
}

function write(s: Struct, values: Record<string, unknown>, view: DataView, at: number) {
  for (const [name, kind] of s.fields) {
    const value = values[name]
    if (typeof kind === 'object') write(kind, (value ?? {}) as Record<string, unknown>, view, at)
    else if (kind === 'u16') view.setUint16(at, Number(value ?? 0), true)
    else if (kind === 'u32') view.setUint32(at, Number(value ?? 0) >>> 0, true)
    else if (kind === 'i32') view.setInt32(at, Number(value ?? 0), true)
    else if (kind === 'u64' || kind === 'u64big') view.setBigUint64(at, BigInt((value as number | bigint | undefined) ?? 0), true)
    at += fieldSize(kind)
  }
}

export const InHeader = struct([['len', 'u32'], ['opcode', 'u32'], ['unique', 'u64big'], ['nodeid', 'u64'], ['uid', 'u32'], ['gid', 'u32'], ['pid', 'u32'], ['total_extlen', 'u16'], ['padding', 2]])
export const OutHeader = struct([['len', 'u32'], ['error', 'i32'], ['unique', 'u64big']])
export const Attr = struct([
  ['ino', 'u64'], ['size', 'u64'], ['blocks', 'u64'], ['atime', 'u64'], ['mtime', 'u64'], ['ctime', 'u64'],
  ['atimensec', 'u32'], ['mtimensec', 'u32'], ['ctimensec', 'u32'], ['mode', 'u32'], ['nlink', 'u32'],
  ['uid', 'u32'], ['gid', 'u32'], ['rdev', 'u32'], ['blksize', 'u32'], ['flags', 'u32'],
])
export const EntryOut = struct([['nodeid', 'u64'], ['generation', 'u64'], ['entry_valid', 'u64'], ['attr_valid', 'u64'], ['entry_valid_nsec', 'u32'], ['attr_valid_nsec', 'u32'], ['attr', Attr]])
export const AttrOut = struct([['attr_valid', 'u64'], ['attr_valid_nsec', 'u32'], ['dummy', 4], ['attr', Attr]])
export const OpenOut = struct([['fh', 'u64'], ['open_flags', 'u32'], ['backing_id', 'i32']])
export const WriteOut = struct([['size', 'u32'], ['padding', 4]])
export const StatfsOut = struct([['blocks', 'u64'], ['bfree', 'u64'], ['bavail', 'u64'], ['files', 'u64'], ['ffree', 'u64'], ['bsize', 'u32'], ['namelen', 'u32'], ['frsize', 'u32'], ['padding', 4], ['spare', 24]])
export const InitIn = struct([['major', 'u32'], ['minor', 'u32'], ['max_readahead', 'u32'], ['flags', 'u32'], ['flags2', 'u32'], ['unused', 44]])
export const InitOut = struct([
  ['major', 'u32'], ['minor', 'u32'], ['max_readahead', 'u32'], ['flags', 'u32'], ['max_background', 'u16'], ['congestion_threshold', 'u16'],
  ['max_write', 'u32'], ['time_gran', 'u32'], ['max_pages', 'u16'], ['map_alignment', 'u16'], ['flags2', 'u32'], ['max_stack_depth', 'u32'],
  ['request_timeout', 'u16'], ['unused', 22],
])
export const GetattrIn = struct([['getattr_flags', 'u32'], ['dummy', 4], ['fh', 'u64']])
export const SetattrIn = struct([
  ['valid', 'u32'], ['padding', 4], ['fh', 'u64'], ['size', 'u64'], ['lock_owner', 'u64'], ['atime', 'u64'], ['mtime', 'u64'], ['ctime', 'u64'],
  ['atimensec', 'u32'], ['mtimensec', 'u32'], ['ctimensec', 'u32'], ['mode', 'u32'], ['unused4', 4], ['uid', 'u32'], ['gid', 'u32'], ['unused5', 4],
])
export const MkdirIn = struct([['mode', 'u32'], ['umask', 'u32']])
export const CreateIn = struct([['flags', 'u32'], ['mode', 'u32'], ['umask', 'u32'], ['open_flags', 'u32']])
export const OpenIn = struct([['flags', 'u32'], ['open_flags', 'u32']])
export const ReadIn = struct([['fh', 'u64'], ['offset', 'u64'], ['size', 'u32'], ['read_flags', 'u32'], ['lock_owner', 'u64'], ['flags', 'u32'], ['padding', 4]])
export const WriteIn = struct([['fh', 'u64'], ['offset', 'u64'], ['size', 'u32'], ['write_flags', 'u32'], ['lock_owner', 'u64'], ['flags', 'u32'], ['padding', 4]])
export const ReleaseIn = struct([['fh', 'u64'], ['flags', 'u32'], ['release_flags', 'u32'], ['lock_owner', 'u64']])
export const FlushIn = struct([['fh', 'u64'], ['unused', 4], ['padding', 4], ['lock_owner', 'u64']])
export const FsyncIn = struct([['fh', 'u64'], ['fsync_flags', 'u32'], ['padding', 4]])
export const RenameIn = struct([['newdir', 'u64']])
export const Rename2In = struct([['newdir', 'u64'], ['flags', 'u32'], ['padding', 4]])
export const ForgetIn = struct([['nlookup', 'u64']])
export const BatchForgetIn = struct([['count', 'u32'], ['dummy', 4]])
export const ForgetOne = struct([['nodeid', 'u64'], ['nlookup', 'u64']])
export const AccessIn = struct([['mask', 'u32'], ['padding', 4]])
export const GetxattrIn = struct([['size', 'u32'], ['padding', 4]])
export const GetxattrOut = struct([['size', 'u32'], ['padding', 4]])
export const InterruptIn = struct([['unique', 'u64big']])
/** `fuse_dirent` up to its name. */
export const Dirent = struct([['ino', 'u64'], ['off', 'u64'], ['namelen', 'u32'], ['type', 'u32']])

export type AttrValues = Values<typeof Attr.fields>
export type EntryValues = Values<typeof EntryOut.fields>

// ── constants ───────────────────────────────────────────────────────────────

export const KERNEL_MAJOR = 7
/** The minor this server speaks: every struct above has its 7.31 size. */
export const KERNEL_MINOR = 31

export const Opcode = {
  LOOKUP: 1, FORGET: 2, GETATTR: 3, SETATTR: 4, READLINK: 5, SYMLINK: 6, MKNOD: 8, MKDIR: 9, UNLINK: 10, RMDIR: 11, RENAME: 12, LINK: 13,
  OPEN: 14, READ: 15, WRITE: 16, STATFS: 17, RELEASE: 18, FSYNC: 20, SETXATTR: 21, GETXATTR: 22, LISTXATTR: 23, REMOVEXATTR: 24, FLUSH: 25,
  INIT: 26, OPENDIR: 27, READDIR: 28, RELEASEDIR: 29, FSYNCDIR: 30, ACCESS: 34, CREATE: 35, INTERRUPT: 36, DESTROY: 38, BATCH_FORGET: 42,
  READDIRPLUS: 44, RENAME2: 45,
} as const

export const InitFlag = {
  ASYNC_READ: 1 << 0,
  BIG_WRITES: 1 << 5,
  DO_READDIRPLUS: 1 << 13,
  READDIRPLUS_AUTO: 1 << 14,
  WRITEBACK_CACHE: 1 << 16,
  PARALLEL_DIROPS: 1 << 18,
  MAX_PAGES: 1 << 22,
} as const

export const FATTR = { MODE: 1 << 0, UID: 1 << 1, GID: 1 << 2, SIZE: 1 << 3, ATIME: 1 << 4, MTIME: 1 << 5, ATIME_NOW: 1 << 7, MTIME_NOW: 1 << 8 } as const
export const FOPEN_KEEP_CACHE = 1 << 1
export const O_EXCL = 0o200

export const S_IFMT = 0o170000
export const S_IFIFO = 0o010000
export const S_IFDIR = 0o040000
export const S_IFREG = 0o100000
export const S_IFLNK = 0o120000
/** `fuse_dirent.type`: the `DT_*` value, which is the `S_IF*` type shifted down. */
export const direntType = (mode: number) => (mode & S_IFMT) >>> 12

/** Linux errno values (the kernel this protocol talks to is Linux). */
const errno = {
  EPERM: 1, ENOENT: 2, EIO: 5, EBADF: 9, EACCES: 13, EBUSY: 16, EEXIST: 17, EXDEV: 18, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, EFBIG: 27,
  ENOSPC: 28, EROFS: 30, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40, ENODATA: 61, EPROTO: 71, ENOTSUP: 95, ETIMEDOUT: 110,
}
export const ERRNO: Readonly<typeof errno> = errno

export function errnoFor(code: ComputerErrorCode): number {
  return ERRNO[code]
}

// ── requests and replies ────────────────────────────────────────────────────

export type RequestHeader = Values<typeof InHeader.fields>

/** The header and the body of one request, or null when the bytes are not one. */
export function parseRequest(bytes: Uint8Array): { header: RequestHeader; body: Uint8Array } | null {
  if (bytes.byteLength < InHeader.size) return null
  const header = decode(InHeader, bytes)
  if (header.len < InHeader.size || header.len > bytes.byteLength) return null
  return { header, body: bytes.subarray(InHeader.size, header.len) }
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()

/** The NUL-terminated UTF-8 string at `offset` and the offset after its NUL, or null. */
export function cString(bytes: Uint8Array, offset: number): { value: string; next: number } | null {
  const end = bytes.indexOf(0, offset)
  if (end < 0) return null
  try {
    return { value: utf8.decode(bytes.subarray(offset, end)), next: end + 1 }
  } catch {
    return null
  }
}

/** One whole reply: `fuse_out_header` (error as a negative errno) and the payload parts. */
export function replyBytes(unique: bigint, errno: number, parts: Uint8Array[] = []): Uint8Array {
  const len = OutHeader.size + parts.reduce((n, p) => n + p.byteLength, 0)
  const out = new Uint8Array(len)
  encode(OutHeader, { len, error: -errno, unique }, out)
  let at = OutHeader.size
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

const align8 = (n: number) => (n + 7) & ~7

/** READDIR / READDIRPLUS payload: records 8-byte aligned, never past the kernel's `size`. */
export class DirBuffer {
  private readonly out: Uint8Array
  private used = 0

  constructor(
    max: number,
    private readonly plus: boolean,
  ) {
    this.out = new Uint8Array(max)
  }

  /** Adds one record; false when it does not fit (the kernel asks again from its `off`). */
  add(record: { ino: number; off: number; type: number; name: string; entry?: EntryValues }): boolean {
    const name = encoder.encode(record.name)
    const head = this.plus ? EntryOut.size + Dirent.size : Dirent.size
    const size = align8(head + name.byteLength)
    if (this.used + size > this.out.byteLength) return false
    if (this.plus) encode(EntryOut, record.entry ?? {}, this.out, this.used)
    encode(Dirent, { ino: record.ino, off: record.off, namelen: name.byteLength, type: record.type }, this.out, this.used + head - Dirent.size)
    this.out.set(name, this.used + head)
    this.used += size
    return true
  }

  bytes(): Uint8Array {
    return this.out.subarray(0, this.used)
  }
}
