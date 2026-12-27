/**
 * Bytes held as a list of chunks, in order, never joined into one buffer. The
 * git proxy reads a checked push's pack this way (git-proxy/push-body.ts), so
 * the process holds the pack once. The holder may empty `chunks` in place when
 * it lets the bytes go: a reader then sees no more bytes.
 */
export interface ByteChunks {
  readonly chunks: Uint8Array[];
  /** The byte count of `chunks` when the list was made. */
  readonly length: number;
}

/** `chunks` as {@link ByteChunks}; one `Uint8Array` is one chunk. */
export function byteChunks(bytes: Uint8Array | Uint8Array[]): ByteChunks {
  const chunks = bytes instanceof Uint8Array ? [bytes] : bytes;
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  return { chunks, length };
}

/** The bytes of `chunks` from offset `start` on, as views of the same memory: nothing is copied. */
export function chunksFrom(chunks: readonly Uint8Array[], start: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const end = offset + chunk.length;
    if (end > start) out.push(offset >= start ? chunk : chunk.subarray(start - offset));
    offset = end;
  }
  return out;
}

/**
 * A reader of {@link ByteChunks} at offsets that only move forward (a pack
 * walk): each call finds its chunk from the last one, so a walk over N chunks
 * steps through them once.
 */
export class ChunkCursor {
  private index = 0;
  /** The offset of `chunks[index]`. */
  private start = 0;

  constructor(private readonly bytes: ByteChunks) {}

  /** The chunk that holds `offset`, or null past the end (or before the cursor). */
  private chunkAt(offset: number): Uint8Array | null {
    const chunks = this.bytes.chunks;
    if (offset < this.start) return null;
    while (this.index < chunks.length && offset >= this.start + chunks[this.index]!.length) {
      this.start += chunks[this.index]!.length;
      this.index += 1;
    }
    return this.index < chunks.length ? chunks[this.index]! : null;
  }

  /** The byte at `offset`, or undefined past the end. */
  byteAt(offset: number): number | undefined {
    const chunk = this.chunkAt(offset);
    return chunk ? chunk[offset - this.start] : undefined;
  }

  /** The bytes from `offset` to the end of its chunk, at most `max`: a view, never a copy. Empty past the end. */
  viewAt(offset: number, max: number): Uint8Array {
    const chunk = this.chunkAt(offset);
    if (!chunk) return new Uint8Array(0);
    const from = offset - this.start;
    return chunk.subarray(from, Math.min(chunk.length, from + max));
  }

  /**
   * The bytes [offset, end), clipped to the bytes held: a view when one chunk
   * holds them all, else one copy of `end - offset` bytes (the caller bounds it).
   */
  range(offset: number, end: number): Uint8Array {
    const first = this.viewAt(offset, end - offset);
    if (first.length === end - offset || first.length === 0) return first;
    const parts = [first];
    let length = first.length;
    for (let index = this.index + 1; index < this.bytes.chunks.length && offset + length < end; index += 1) {
      const chunk = this.bytes.chunks[index]!;
      const part = chunk.subarray(0, Math.min(chunk.length, end - offset - length));
      parts.push(part);
      length += part.length;
    }
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}
