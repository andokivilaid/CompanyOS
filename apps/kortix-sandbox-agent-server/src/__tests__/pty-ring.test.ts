import { describe, expect, it } from 'bun:test'
import { ByteRing } from '@/routes/kortix/pty-ring'

const bytes = (text: string) => new TextEncoder().encode(text)
const text = (b: Uint8Array | null) => (b === null ? null : new TextDecoder().decode(b))

describe('ByteRing', () => {
  it('gives every byte an absolute offset and reads from any of them', () => {
    const ring = new ByteRing(1024)
    ring.append(bytes('hello '), true)
    ring.append(bytes('world\n'), true)
    expect(ring.base).toBe(0)
    expect(ring.total).toBe(12)
    expect(text(ring.read(0, 100))).toBe('hello world\n')
    expect(text(ring.read(4, 100))).toBe('o world\n')
    expect(text(ring.read(4, 3))).toBe('o w')
    expect(text(ring.read(12, 100))).toBe('')
    expect(text(ring.read(99, 100))).toBe('')
  })

  it('answers null for an offset older than what it holds', () => {
    const ring = new ByteRing(8)
    ring.append(bytes('aaaa'), true)
    ring.append(bytes('bbbb'), true)
    ring.append(bytes('cccc'), true)
    expect(ring.base).toBe(4)
    expect(ring.total).toBe(12)
    expect(ring.read(0, 100)).toBeNull()
    expect(text(ring.read(4, 100))).toBe('bbbbcccc')
  })

  it('reports each chunk it drops, oldest first', () => {
    const dropped: string[] = []
    const ring = new ByteRing(8, (b) => dropped.push(text(b)!))
    for (const part of ['aaaa', 'bbbb', 'cccc', 'dddd']) ring.append(bytes(part), true)
    expect(dropped).toEqual(['aaaa', 'bbbb'])
  })

  it('never begins inside a sequence: it drops on to the next boundary', () => {
    const ring = new ByteRing(8)
    ring.append(bytes('aaaa'), true)
    ring.append(bytes('\x1b['), false) // the next chunk starts inside a sequence
    ring.append(bytes('31m!'), true)
    ring.append(bytes('zzzz'), true)
    // Over capacity drops 'aaaa' and '\x1b['; '31m!' starts inside the sequence, so it goes too.
    expect(text(ring.read(ring.base, 100))).toBe('zzzz')
    expect(ring.base).toBe(10)
  })

  it('keeps half its capacity when the stream never reaches a boundary', () => {
    const ring = new ByteRing(8)
    for (let i = 0; i < 10; i++) ring.append(bytes('xx'), false)
    expect(ring.total).toBe(20)
    expect(ring.total - ring.base).toBeGreaterThanOrEqual(4)
    expect(ring.total - ring.base).toBeLessThanOrEqual(8)
  })

  it('starts a fresh client at the beginning while everything fits', () => {
    const ring = new ByteRing(1024)
    ring.append(bytes('$ ls\n'), true)
    ring.append(bytes('a  b\n$ '), true)
    expect(ring.freshStart(64)).toBe(0)
  })

  it('starts a fresh client at the start of a line inside the replay window', () => {
    const ring = new ByteRing(1024)
    ring.append(bytes('0123456789\n'), true) // 0..11
    ring.append(bytes('line two\n'), true) // 11..20
    ring.append(bytes('line three\n$ '), true) // 20..33
    // The last 16 bytes begin inside "line two". The chunk at 20 follows a newline: a line starts there.
    expect(ring.freshStart(16)).toBe(20)
    expect(text(ring.read(ring.freshStart(16), 100))).toBe('line three\n$ ')
    expect(text(ring.read(ring.freshStart(24), 100))).toBe('line two\nline three\n$ ')
  })

  it('skips to the next newline when the window begins in the middle of a line', () => {
    const ring = new ByteRing(1024)
    ring.append(bytes('x'.repeat(40)), true) // 0..40
    ring.append(bytes('tail of a long line\nnext\n$ '), true) // 40..67
    expect(text(ring.read(ring.freshStart(30), 100))).toBe('next\n$ ')
  })

  it('finds a line start inside one chunk larger than the window', () => {
    const ring = new ByteRing(1024)
    ring.append(bytes('$ flood\n'), true) // 0..8
    // One read longer than the window: it starts before the window and ends with two lines.
    ring.append(bytes(`${'x'.repeat(100)}\nend-marker\n`), true) // 8..120
    expect(text(ring.read(ring.freshStart(16), 100))).toBe('end-marker\n')
  })

  it('starts a fresh client at total when the window holds no boundary', () => {
    const ring = new ByteRing(1024)
    ring.append(bytes('a'.repeat(100)), true)
    ring.append(bytes('\x1b]0;'), false)
    ring.append(bytes('title'), false)
    expect(ring.freshStart(4)).toBe(ring.total)
  })
})
