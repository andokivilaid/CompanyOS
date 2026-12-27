/**
 * The FUSE wire, pinned against `<linux/fuse.h>`: every struct the server reads
 * or writes, checked byte by byte against a layout built by hand here.
 */
import { describe, expect, test } from 'bun:test'
import { constants } from 'node:os'
import { COMPUTER_ERROR_CODES } from '@kortix/api-contract/computer-link'
import {
  AccessIn,
  Attr,
  AttrOut,
  BatchForgetIn,
  CreateIn,
  decode,
  DirBuffer,
  Dirent,
  encode,
  EntryOut,
  ERRNO,
  errnoFor,
  FlushIn,
  ForgetIn,
  ForgetOne,
  FsyncIn,
  GetattrIn,
  GetxattrIn,
  GetxattrOut,
  InHeader,
  InitIn,
  InitOut,
  InterruptIn,
  MkdirIn,
  OpenIn,
  OpenOut,
  OutHeader,
  parseRequest,
  ReadIn,
  ReleaseIn,
  Rename2In,
  RenameIn,
  replyBytes,
  SetattrIn,
  StatfsOut,
  WriteIn,
  WriteOut,
  cString,
} from '@/services/computer-link/fuse/protocol'

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

describe('struct sizes match <linux/fuse.h>', () => {
  const sizes: Array<[string, { size: number }, number]> = [
    ['fuse_in_header', InHeader, 40],
    ['fuse_out_header', OutHeader, 16],
    ['fuse_attr', Attr, 88],
    ['fuse_entry_out', EntryOut, 128],
    ['fuse_attr_out', AttrOut, 104],
    ['fuse_open_out', OpenOut, 16],
    ['fuse_write_out', WriteOut, 8],
    ['fuse_statfs_out', StatfsOut, 80],
    ['fuse_init_in', InitIn, 64],
    ['fuse_init_out', InitOut, 64],
    ['fuse_getattr_in', GetattrIn, 16],
    ['fuse_setattr_in', SetattrIn, 88],
    ['fuse_mkdir_in', MkdirIn, 8],
    ['fuse_create_in', CreateIn, 16],
    ['fuse_open_in', OpenIn, 8],
    ['fuse_read_in', ReadIn, 40],
    ['fuse_write_in', WriteIn, 40],
    ['fuse_release_in', ReleaseIn, 24],
    ['fuse_flush_in', FlushIn, 24],
    ['fuse_fsync_in', FsyncIn, 16],
    ['fuse_rename_in', RenameIn, 8],
    ['fuse_rename2_in', Rename2In, 16],
    ['fuse_forget_in', ForgetIn, 8],
    ['fuse_batch_forget_in', BatchForgetIn, 8],
    ['fuse_forget_one', ForgetOne, 16],
    ['fuse_access_in', AccessIn, 8],
    ['fuse_getxattr_in', GetxattrIn, 8],
    ['fuse_getxattr_out', GetxattrOut, 8],
    ['fuse_interrupt_in', InterruptIn, 8],
    ['fuse_dirent (without the name)', Dirent, 24],
  ]
  for (const [name, struct, size] of sizes) {
    test(`${name} is ${size} bytes`, () => expect(struct.size).toBe(size))
  }
})

describe('requests decode from the kernel layout', () => {
  test('fuse_in_header and the body after it', () => {
    const bytes = new Uint8Array(40 + 6)
    const v = view(bytes)
    v.setUint32(0, 46, true) // len
    v.setUint32(4, 1, true) // opcode LOOKUP
    v.setBigUint64(8, 0x1_0000_0002n, true) // unique
    v.setBigUint64(16, 7n, true) // nodeid
    v.setUint32(24, 1000, true)
    v.setUint32(28, 1001, true)
    v.setUint32(32, 4242, true)
    bytes.set(new TextEncoder().encode('notes\0'), 40)
    const req = parseRequest(bytes)!
    expect(req.header).toEqual({ len: 46, opcode: 1, unique: 0x1_0000_0002n, nodeid: 7, uid: 1000, gid: 1001, pid: 4242, total_extlen: 0 })
    expect(cString(req.body, 0)).toEqual({ value: 'notes', next: 6 })
  })

  test('a short or overlong header is no request', () => {
    expect(parseRequest(new Uint8Array(39))).toBeNull()
    const bytes = new Uint8Array(40)
    view(bytes).setUint32(0, 41, true)
    expect(parseRequest(bytes)).toBeNull()
  })

  test('fuse_init_in, including the 16-byte form of an older kernel', () => {
    const bytes = new Uint8Array(64)
    const v = view(bytes)
    v.setUint32(0, 7, true)
    v.setUint32(4, 39, true)
    v.setUint32(8, 131072, true)
    v.setUint32(12, 0x3fff_ffff, true)
    v.setUint32(16, 5, true)
    expect(decode(InitIn, bytes)).toEqual({ major: 7, minor: 39, max_readahead: 131072, flags: 0x3fff_ffff, flags2: 5 })
    expect(decode(InitIn, bytes.subarray(0, 16))).toEqual({ major: 7, minor: 39, max_readahead: 131072, flags: 0x3fff_ffff, flags2: 0 })
  })

  test('fuse_setattr_in', () => {
    const bytes = new Uint8Array(88)
    const v = view(bytes)
    v.setUint32(0, 0b11_1000, true) // SIZE | ATIME | MTIME
    v.setBigUint64(8, 9n, true) // fh
    v.setBigUint64(16, 5n, true) // size
    v.setBigUint64(32, 1_700_000_000n, true) // atime
    v.setBigUint64(40, 1_700_000_001n, true) // mtime
    v.setUint32(56, 500_000_000, true) // atimensec
    v.setUint32(60, 250_000_000, true) // mtimensec
    v.setUint32(68, 0o100644, true) // mode
    v.setUint32(76, 1000, true) // uid
    v.setUint32(80, 1000, true) // gid
    const got = decode(SetattrIn, bytes)
    expect(got).toMatchObject({ valid: 0b11_1000, fh: 9, size: 5, atime: 1_700_000_000, mtime: 1_700_000_001, atimensec: 500_000_000, mtimensec: 250_000_000, mode: 0o100644, uid: 1000, gid: 1000 })
  })

  test('fuse_read_in and fuse_write_in', () => {
    const bytes = new Uint8Array(40)
    const v = view(bytes)
    v.setBigUint64(0, 3n, true)
    v.setBigUint64(8, 3n * 1024n * 1024n, true)
    v.setUint32(16, 131072, true)
    v.setUint32(32, 0o2, true)
    expect(decode(ReadIn, bytes)).toMatchObject({ fh: 3, offset: 3 * 1024 * 1024, size: 131072, flags: 2 })
    expect(decode(WriteIn, bytes)).toMatchObject({ fh: 3, offset: 3 * 1024 * 1024, size: 131072, flags: 2 })
  })

  test('fuse_create_in, fuse_mkdir_in, fuse_open_in', () => {
    const create = new Uint8Array(16)
    const v = view(create)
    v.setUint32(0, 0o1101, true) // O_WRONLY|O_CREAT|O_TRUNC
    v.setUint32(4, 0o100666, true)
    v.setUint32(8, 0o022, true)
    expect(decode(CreateIn, create)).toEqual({ flags: 0o1101, mode: 0o100666, umask: 0o022, open_flags: 0 })
    expect(decode(MkdirIn, create.subarray(4, 12))).toEqual({ mode: 0o100666, umask: 0o022 })
    expect(decode(OpenIn, create.subarray(0, 8))).toEqual({ flags: 0o1101, open_flags: 0o100666 })
  })

  test('fuse_rename2_in, fuse_rename_in', () => {
    const bytes = new Uint8Array(16)
    view(bytes).setBigUint64(0, 12n, true)
    view(bytes).setUint32(8, 1, true)
    expect(decode(Rename2In, bytes)).toEqual({ newdir: 12, flags: 1 })
    expect(decode(RenameIn, bytes)).toEqual({ newdir: 12 })
  })

  test('forget, batch forget, release, flush, fsync, access, getxattr, interrupt, getattr', () => {
    const bytes = new Uint8Array(24)
    const v = view(bytes)
    v.setBigUint64(0, 21n, true)
    v.setBigUint64(8, 4n, true)
    v.setUint32(16, 2, true)
    expect(decode(ForgetIn, bytes)).toEqual({ nlookup: 21 })
    expect(decode(ForgetOne, bytes)).toEqual({ nodeid: 21, nlookup: 4 })
    expect(decode(BatchForgetIn, bytes)).toEqual({ count: 21 })
    expect(decode(ReleaseIn, bytes)).toEqual({ fh: 21, flags: 4, release_flags: 0, lock_owner: 2 })
    expect(decode(FlushIn, bytes)).toEqual({ fh: 21, lock_owner: 2 })
    expect(decode(FsyncIn, bytes)).toEqual({ fh: 21, fsync_flags: 4 })
    expect(decode(AccessIn, bytes)).toEqual({ mask: 21 })
    expect(decode(GetxattrIn, bytes)).toEqual({ size: 21 })
    expect(decode(InterruptIn, bytes)).toEqual({ unique: 21n })
    expect(decode(GetattrIn, bytes)).toEqual({ getattr_flags: 21, fh: 4 })
  })

  test('a NUL-terminated name pair (rename)', () => {
    const bytes = new TextEncoder().encode('a.txt\0Ünïcode.md\0')
    const first = cString(bytes, 0)!
    expect(first).toEqual({ value: 'a.txt', next: 6 })
    expect(cString(bytes, first.next)?.value).toBe('Ünïcode.md')
    expect(cString(new TextEncoder().encode('no-terminator'), 0)).toBeNull()
  })
})

describe('replies encode in the kernel layout', () => {
  const attr = {
    ino: 77,
    size: 3 * 1024 * 1024,
    blocks: 6144,
    atime: 1_700_000_000,
    mtime: 1_700_000_001,
    ctime: 1_700_000_002,
    atimensec: 1,
    mtimensec: 2,
    ctimensec: 3,
    mode: 0o100644,
    nlink: 1,
    uid: 1000,
    gid: 1001,
    rdev: 0,
    blksize: 4096,
    flags: 0,
  }
  const expectAttrAt = (v: DataView, at: number) => {
    expect(v.getBigUint64(at, true)).toBe(77n)
    expect(v.getBigUint64(at + 8, true)).toBe(3n * 1024n * 1024n)
    expect(v.getBigUint64(at + 16, true)).toBe(6144n)
    expect(v.getBigUint64(at + 24, true)).toBe(1_700_000_000n)
    expect(v.getBigUint64(at + 32, true)).toBe(1_700_000_001n)
    expect(v.getBigUint64(at + 40, true)).toBe(1_700_000_002n)
    expect([v.getUint32(at + 48, true), v.getUint32(at + 52, true), v.getUint32(at + 56, true)]).toEqual([1, 2, 3])
    expect(v.getUint32(at + 60, true)).toBe(0o100644)
    expect(v.getUint32(at + 64, true)).toBe(1)
    expect(v.getUint32(at + 68, true)).toBe(1000)
    expect(v.getUint32(at + 72, true)).toBe(1001)
    expect(v.getUint32(at + 80, true)).toBe(4096)
  }

  test('fuse_attr round trip', () => {
    const bytes = encode(Attr, attr)
    expect(bytes.byteLength).toBe(88)
    expectAttrAt(view(bytes), 0)
    expect(decode(Attr, bytes)).toEqual(attr)
  })

  test('fuse_entry_out round trip', () => {
    const entry = { nodeid: 9, generation: 0, entry_valid: 1, attr_valid: 1, entry_valid_nsec: 0, attr_valid_nsec: 0, attr }
    const bytes = encode(EntryOut, entry)
    const v = view(bytes)
    expect(bytes.byteLength).toBe(128)
    expect(v.getBigUint64(0, true)).toBe(9n)
    expect(v.getBigUint64(16, true)).toBe(1n)
    expect(v.getBigUint64(24, true)).toBe(1n)
    expectAttrAt(v, 40)
    expect(decode(EntryOut, bytes)).toEqual(entry)
  })

  test('fuse_attr_out round trip', () => {
    const bytes = encode(AttrOut, { attr_valid: 1, attr_valid_nsec: 0, attr })
    expect(bytes.byteLength).toBe(104)
    expect(view(bytes).getBigUint64(0, true)).toBe(1n)
    expectAttrAt(view(bytes), 16)
    expect(decode(AttrOut, bytes).attr).toEqual(attr)
  })

  test('fuse_init_out round trip', () => {
    const init = { major: 7, minor: 31, max_readahead: 1 << 20, flags: 0x0046_6021, max_background: 64, congestion_threshold: 48, max_write: 1 << 20, time_gran: 1, max_pages: 256, map_alignment: 0, flags2: 0, max_stack_depth: 0, request_timeout: 0 }
    const bytes = encode(InitOut, init)
    const v = view(bytes)
    expect(bytes.byteLength).toBe(64)
    expect([v.getUint32(0, true), v.getUint32(4, true), v.getUint32(8, true), v.getUint32(12, true)]).toEqual([7, 31, 1 << 20, 0x0046_6021])
    expect([v.getUint16(16, true), v.getUint16(18, true)]).toEqual([64, 48])
    expect(v.getUint32(20, true)).toBe(1 << 20)
    expect(v.getUint32(24, true)).toBe(1)
    expect(v.getUint16(28, true)).toBe(256)
    expect(decode(InitOut, bytes)).toEqual(init)
  })

  test('fuse_open_out, fuse_write_out, fuse_getxattr_out round trips', () => {
    const open = encode(OpenOut, { fh: 5, open_flags: 2, backing_id: -1 })
    expect(view(open).getBigUint64(0, true)).toBe(5n)
    expect(view(open).getUint32(8, true)).toBe(2)
    expect(view(open).getInt32(12, true)).toBe(-1)
    expect(decode(OpenOut, open)).toEqual({ fh: 5, open_flags: 2, backing_id: -1 })
    const write = encode(WriteOut, { size: 1 << 20 })
    expect(view(write).getUint32(0, true)).toBe(1 << 20)
    expect(decode(WriteOut, write)).toEqual({ size: 1 << 20 })
    expect(decode(GetxattrOut, encode(GetxattrOut, { size: 0 }))).toEqual({ size: 0 })
  })

  test('fuse_statfs_out round trip', () => {
    const st = { blocks: 2 ** 30, bfree: 2 ** 29, bavail: 2 ** 29, files: 2 ** 24, ffree: 2 ** 23, bsize: 4096, namelen: 255, frsize: 4096 }
    const bytes = encode(StatfsOut, st)
    const v = view(bytes)
    expect(v.getBigUint64(0, true)).toBe(2n ** 30n)
    expect(v.getBigUint64(32, true)).toBe(2n ** 23n)
    expect([v.getUint32(40, true), v.getUint32(44, true), v.getUint32(48, true)]).toEqual([4096, 255, 4096])
    expect(decode(StatfsOut, bytes)).toEqual(st)
  })

  test('fuse_out_header: length, negative errno, unique', () => {
    const ok = replyBytes(0x1_0000_0002n, 0, [new Uint8Array([1, 2, 3])])
    expect(ok.byteLength).toBe(19)
    expect(decode(OutHeader, ok)).toEqual({ len: 19, error: 0, unique: 0x1_0000_0002n })
    expect([...ok.subarray(16)]).toEqual([1, 2, 3])
    const failed = replyBytes(4n, ERRNO.ENOENT)
    expect(failed.byteLength).toBe(16)
    expect(view(failed).getInt32(4, true)).toBe(-2)
  })

  test('fuse_dirent records are 8-byte aligned and stop at the buffer size', () => {
    const buffer = new DirBuffer(64, false)
    expect(buffer.add({ ino: 5, off: 1, type: 4, name: '.' })).toBe(true) // 24 + 1 → 32
    expect(buffer.add({ ino: 6, off: 2, type: 8, name: 'abcdefghi' })).toBe(false) // 24 + 9 → 40: 72 > 64
    const bytes = buffer.bytes()
    expect(bytes.byteLength).toBe(32)
    expect(decode(Dirent, bytes)).toEqual({ ino: 5, off: 1, namelen: 1, type: 4 })
    expect(bytes[24]).toBe('.'.charCodeAt(0))
    expect([...bytes.subarray(25, 32)]).toEqual([0, 0, 0, 0, 0, 0, 0])
  })

  test('fuse_direntplus: entry_out then dirent, 8-byte aligned', () => {
    const buffer = new DirBuffer(4096, true)
    const entry = { nodeid: 9, generation: 0, entry_valid: 1, attr_valid: 1, entry_valid_nsec: 0, attr_valid_nsec: 0, attr }
    expect(buffer.add({ ino: 77, off: 3, type: 8, name: 'big.bin', entry })).toBe(true)
    const bytes = buffer.bytes()
    expect(bytes.byteLength).toBe(160) // 128 + 24 + 7 → 159 → 160
    expect(decode(EntryOut, bytes)).toEqual(entry)
    expect(decode(Dirent, bytes, 128)).toEqual({ ino: 77, off: 3, namelen: 7, type: 8 })
    expect(new TextDecoder().decode(bytes.subarray(152, 159))).toBe('big.bin')
  })
})

describe('errno', () => {
  test('every computer error code maps to the Linux errno of that name', () => {
    for (const code of COMPUTER_ERROR_CODES) {
      const linux = code === 'ENOTSUP' ? constants.errno.EOPNOTSUPP : constants.errno[code as keyof typeof constants.errno]
      expect({ code, errno: errnoFor(code) }).toEqual({ code, errno: linux })
    }
  })

  test('the errnos the server answers by itself are the Linux values', () => {
    expect(ERRNO.ENOSYS).toBe(constants.errno.ENOSYS)
    expect(ERRNO.ENODATA).toBe(constants.errno.ENODATA)
    expect(ERRNO.EPROTO).toBe(constants.errno.EPROTO)
    expect(ERRNO.ENOTSUP).toBe(constants.errno.EOPNOTSUPP)
  })
})
