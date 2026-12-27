/**
 * A terminal's output, kept as bytes with absolute offsets.
 *
 * The first byte a terminal prints is offset 0 and offsets never restart, so
 * a client names the next byte it needs and the daemon continues from exactly
 * there. The ring holds the newest `capacity` bytes; `base` is the offset of
 * the oldest byte it still has.
 *
 * Chunks are stored as they arrive (one per PTY read) and never copied again.
 * Each chunk records whether it starts at a boundary: outside an escape
 * sequence and outside a multi-byte character. The ring only ever begins at a
 * boundary, so a replay never starts in the middle of a sequence.
 */

interface RingChunk {
  /** Offset of this chunk's first byte. */
  offset: number
  bytes: Uint8Array
  /** True when the stream is at a boundary just before this chunk. */
  startsAtBoundary: boolean
}

const NEWLINE = 0x0a

export class ByteRing {
  private chunks: RingChunk[] = []
  private size = 0
  private end = 0
  private endsAtBoundary = true
  /** Called with every chunk the ring drops, oldest first. */
  private readonly onDrop: (bytes: Uint8Array) => void

  constructor(
    private readonly capacity: number,
    onDrop: (bytes: Uint8Array) => void = () => {},
  ) {
    this.onDrop = onDrop
  }

  /** Offset of the oldest byte held. Equals `total` while the ring is empty. */
  get base(): number {
    return this.chunks.length > 0 ? this.chunks[0]!.offset : this.end
  }

  /** Offset one past the newest byte. */
  get total(): number {
    return this.end
  }

  /**
   * Append one PTY read. `endsAtBoundary` says whether the stream is at a
   * boundary after this chunk. The ring keeps the bytes; the caller must not
   * reuse the buffer.
   */
  append(bytes: Uint8Array, endsAtBoundary: boolean): void {
    if (bytes.byteLength === 0) return
    this.chunks.push({ offset: this.end, bytes, startsAtBoundary: this.endsAtBoundary })
    this.end += bytes.byteLength
    this.size += bytes.byteLength
    this.endsAtBoundary = endsAtBoundary
    this.trim()
  }

  private trim(): void {
    while (this.size > this.capacity && this.chunks.length > 1) this.dropOldest()
    // Go on to the next boundary. A stream that never reaches one (binary
    // output) stops at half capacity: a cut inside a sequence costs one
    // garbled glyph, an empty ring costs the whole replay.
    while (this.chunks.length > 1 && !this.chunks[0]!.startsAtBoundary && this.size > this.capacity / 2) {
      this.dropOldest()
    }
  }

  private dropOldest(): void {
    const dropped = this.chunks.shift()!
    this.size -= dropped.bytes.byteLength
    this.onDrop(dropped.bytes)
  }

  /**
   * Up to `maxBytes` starting at `from`. Returns `null` when `from` is older
   * than the ring, and an empty array when `from` is at or past `total`.
   */
  read(from: number, maxBytes: number): Uint8Array | null {
    if (from < this.base) return null
    if (from >= this.end || maxBytes <= 0) return new Uint8Array(0)
    const index = this.indexOf(from)
    const chunk = this.chunks[index]!
    const start = from - chunk.offset
    const first = chunk.bytes.subarray(start, Math.min(chunk.bytes.byteLength, start + maxBytes))
    if (first.byteLength === maxBytes || index === this.chunks.length - 1) return first
    // Small reads are common (one keystroke echo per chunk): join following
    // chunks so a resume is a few frames, not thousands.
    const parts: Uint8Array[] = [first]
    let length = first.byteLength
    for (let i = index + 1; i < this.chunks.length && length < maxBytes; i++) {
      const bytes = this.chunks[i]!.bytes
      const part = bytes.subarray(0, Math.min(bytes.byteLength, maxBytes - length))
      parts.push(part)
      length += part.byteLength
    }
    const out = new Uint8Array(length)
    let at = 0
    for (const part of parts) {
      out.set(part, at)
      at += part.byteLength
    }
    return out
  }

  /**
   * Where a client with no offset starts: the start of a line, at a boundary,
   * at most `maxBytes` before `total`. Returns `total` when the ring holds no
   * boundary in that range.
   */
  freshStart(maxBytes: number): number {
    if (this.chunks.length === 0) return this.end
    // Everything the ring holds fits: replay it all.
    if (this.size <= maxBytes && this.chunks[0]!.startsAtBoundary) return this.base
    const earliest = this.end - maxBytes
    for (let i = this.indexOf(Math.max(earliest, this.base)); i < this.chunks.length; i++) {
      const chunk = this.chunks[i]!
      if (!chunk.startsAtBoundary) continue
      if (chunk.offset < earliest) {
        // One read longer than the window holds `earliest`: the first newline
        // after `earliest` in it ends a line, as in a later chunk.
        const newline = chunk.bytes.indexOf(NEWLINE, earliest - chunk.offset)
        if (newline >= 0) return chunk.offset + newline + 1
        continue
      }
      // The stream is outside any sequence here. A chunk right after a
      // newline starts a line; otherwise the first newline from here ends the
      // line this chunk starts inside.
      const before = i > 0 ? this.chunks[i - 1]!.bytes : null
      if (before && before[before.byteLength - 1] === NEWLINE) return chunk.offset
      for (let j = i; j < this.chunks.length; j++) {
        const newline = this.chunks[j]!.bytes.indexOf(NEWLINE)
        if (newline >= 0) return this.chunks[j]!.offset + newline + 1
      }
      return chunk.offset
    }
    return this.end
  }

  /** Index of the chunk that holds `offset`. The caller checks the range. */
  private indexOf(offset: number): number {
    let low = 0
    let high = this.chunks.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (this.chunks[mid]!.offset <= offset) low = mid
      else high = mid - 1
    }
    return low
  }
}
