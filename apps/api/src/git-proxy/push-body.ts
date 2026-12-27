/**
 * The body of one push (POST git-receive-pack) as the gate reads it: the
 * command section, then the pack of a checked push, then what the gate
 * forwards to the upstream.
 *
 * Bounds, each a number:
 * - The command section is read within COMMAND_SECTION_DEADLINE_MS (10 s),
 *   and at most `MAX_COMMAND_SECTION_BYTES` (1 MiB) of it (receive-pack.ts).
 * - The push-option section is walked at most
 *   `MAX_PUSH_OPTION_SECTION_BYTES` (1 MiB, its flush-pkt included) far
 *   (receive-pack.ts): a longer one is invalid (`packStart`).
 * - A checked push reads its body up to the cap its caller names
 *   (`MAX_CHECKED_PUSH_BYTES`, 32 MiB), within PACK_READ_DEADLINE_MS (60 s)
 *   from the first pack read. Each byte it holds is taken from the pack
 *   buffer budget first (push-buffer-budget.ts: 128 MiB per process, 64 MiB
 *   per account). Past the budget it reads no more.
 * - The bytes it holds are forwarded within UPLOAD_DEADLINE_MS (60 s): an
 *   upstream that does not take them in time has its request aborted.
 *
 * One copy: the pack is read into blocks. The first is PACK_BLOCK_MIN_BYTES
 * (64 KiB); each next one is as large as all blocks before it, up to
 * PACK_BLOCK_MAX_BYTES (1 MiB): 36 blocks for 32 MiB. The check gets those
 * blocks (shared/byte-chunks.ts), the upstream gets the same blocks, and
 * nothing joins them into one buffer. The budget counts each block whole, so
 * a push holds its body plus one block not filled: at most 1 MiB, and at most
 * as many bytes as the blocks before it hold. The command section is read
 * into the growing buffer of its parser, each chunk parsed once
 * (`ReceivePackCommandParser`, receive-pack.ts), then kept as an exact copy
 * (the head, at most `MAX_COMMAND_SECTION_BYTES` plus one chunk), which the
 * pack read counts first; the pack bytes that came with it go into the
 * blocks.
 *
 * `release()` gives every byte back to the budget, stops the reads and the
 * deadlines, and drops the blocks. The route calls it when the request ends:
 * answered, refused, failed, or cut.
 */
import { byteChunks, chunksFrom, ChunkCursor, type ByteChunks } from '../shared/byte-chunks';
import { leasePushBuffer, type PushBufferLease } from './push-buffer-budget';
import {
  MAX_COMMAND_SECTION_BYTES,
  MAX_PUSH_OPTION_SECTION_BYTES,
  pktLineLength,
  ReceivePackCommandParser,
  type ReceivePackParse,
} from './receive-pack';

/** The time a push has to send its whole command section: 10 s. Past it the push is cut (408). */
export const COMMAND_SECTION_DEADLINE_MS = 10_000;
/**
 * The time a checked push has to send its pack, from the first pack read:
 * 60 s (a 32 MiB pack at about 4.5 Mbit/s). Past it the gate reads no more: a
 * served workspace cuts the push (408), the manifest check alone forwards it
 * unchecked.
 */
export const PACK_READ_DEADLINE_MS = 60_000;
/**
 * The time the upstream has to take the bytes the gate holds for a push: 60 s.
 * Past it the upstream request is aborted (502) and the bytes go back to the
 * budget.
 */
export const UPLOAD_DEADLINE_MS = 60_000;
/** The first block a pack is read into: 64 KiB. Each next block is as large as all blocks before it, up to PACK_BLOCK_MAX_BYTES. */
export const PACK_BLOCK_MIN_BYTES = 64 * 1024;
/** The largest block a pack is read into: 1 MiB, the most budget one push takes and does not fill. */
export const PACK_BLOCK_MAX_BYTES = 1024 * 1024;

const deadlines = {
  commandSectionMs: COMMAND_SECTION_DEADLINE_MS,
  packReadMs: PACK_READ_DEADLINE_MS,
  uploadMs: UPLOAD_DEADLINE_MS,
};

/** Test seam: shorten the deadlines (ms), or restore the defaults with null. */
export function setPushBodyDeadlinesForTests(next: { commandSectionMs?: number; packReadMs?: number; uploadMs?: number } | null): void {
  deadlines.commandSectionMs = next?.commandSectionMs ?? COMMAND_SECTION_DEADLINE_MS;
  deadlines.packReadMs = next?.packReadMs ?? PACK_READ_DEADLINE_MS;
  deadlines.uploadMs = next?.uploadMs ?? UPLOAD_DEADLINE_MS;
}

/** The command section of a push. */
export type ParsedCommands = Extract<ReceivePackParse, { status: 'ok' }>;

export type CommandsRead =
  | { status: 'ok'; parsed: ParsedCommands }
  | { status: 'invalid'; reason: string }
  /** Over `MAX_COMMAND_SECTION_BYTES` with no end in sight. */
  | { status: 'too-large' }
  /** The client stopped sending (past the deadline) or its stream failed. */
  | { status: 'stalled' };

export type PackRead =
  /** The whole body was read: its pack as the blocks it was read into, or null when it has none. */
  | { kind: 'read'; pack: ByteChunks | null }
  /** The whole body was read, and its push-option section is not whole pkt-lines that end with a flush-pkt within its bound (`packStart`). */
  | { kind: 'invalid'; reason: string }
  /** The body runs past the cap the caller named. */
  | { kind: 'too-large' }
  /** The pack buffer budget is spent: the gate reads no more. */
  | { kind: 'busy' }
  /** The client stopped sending (past the deadline) or its stream failed. */
  | { kind: 'stalled' };

type Next = Uint8Array | null | 'stalled';

const EMPTY = new Uint8Array(0);

export class PushBody {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly lease: PushBufferLease;
  /** The bytes read so far, in order: filled views of the head and of each block. */
  private readonly parts: Uint8Array[] = [];
  /** The budget each part took (0: not counted); given back when the upstream takes the part. */
  private readonly charges: number[] = [];
  /** The command section, an exact copy once it is read. */
  private head: Uint8Array = EMPTY;
  /** The pack bytes read with the command section, until the pack read moves them into blocks. */
  private rest: Uint8Array = EMPTY;
  private block: Uint8Array | null = null;
  private blockFill = 0;
  /** The bytes of all blocks made. */
  private blockBytes = 0;
  /** Body bytes read. */
  private bytes = 0;
  /** A read started and not yet taken: it outlives a deadline, so no chunk is lost. */
  private pending: ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> | null = null;
  private ended = false;
  private released = false;
  private packRead: Promise<PackRead> | null = null;
  /** The pack handed to the check: emptied in place when the push lets its bytes go. */
  private packView: ByteChunks | null = null;
  private uploadTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(stream: ReadableStream<Uint8Array>, accountId: string) {
    this.reader = stream.getReader();
    this.lease = leasePushBuffer(accountId);
  }

  /**
   * Read the command section, within COMMAND_SECTION_DEADLINE_MS. Each chunk
   * is parsed once, as it arrives: the work is linear in the section's length
   * however the client splits it into chunks. The parser holds the bytes read
   * so far; the push keeps an exact copy of the section from them.
   */
  async readCommands(): Promise<CommandsRead> {
    const until = Date.now() + deadlines.commandSectionMs;
    const commands = new ReceivePackCommandParser();
    let parsed: ReceivePackParse = { status: 'need-more' };
    while (parsed.status === 'need-more') {
      if (this.bytes > MAX_COMMAND_SECTION_BYTES) return { status: 'too-large' };
      const chunk = await this.next(until);
      if (chunk === 'stalled') return { status: 'stalled' };
      if (chunk === null) break;
      this.bytes += chunk.length;
      parsed = commands.push(chunk);
    }
    if (parsed.status !== 'ok') {
      return { status: 'invalid', reason: parsed.status === 'invalid' ? parsed.reason : 'truncated receive-pack request' };
    }
    const read = commands.received();
    this.head = read.slice(0, parsed.commandBytes);
    this.rest = read.subarray(parsed.commandBytes);
    this.parts.push(this.head);
    this.charges.push(0);
    if (this.rest.length > 0) {
      this.parts.push(this.rest);
      this.charges.push(0);
    }
    return { status: 'ok', parsed };
  }

  /**
   * Read the rest of the body, at most `maxBytes` in all, within
   * PACK_READ_DEADLINE_MS, each block taken from the budget first. Read once:
   * a second call answers the same. Call after `readCommands` answered ok.
   */
  readPack(maxBytes: number, parsed: ParsedCommands): Promise<PackRead> {
    this.packRead ??= this.readPackOnce(maxBytes, parsed);
    return this.packRead;
  }

  private async readPackOnce(maxBytes: number, parsed: ParsedCommands): Promise<PackRead> {
    // The command section is counted first, then the pack bytes that came with it move into blocks.
    if (!this.lease.take(this.head.length)) return { kind: 'busy' };
    this.charges[0] = this.head.length;
    if (this.rest.length > 0) {
      const rest = this.rest;
      this.rest = EMPTY;
      this.parts.pop();
      this.charges.pop();
      if (!this.appendBlocks(rest)) return { kind: 'busy' };
    }
    const until = Date.now() + deadlines.packReadMs;
    while (this.bytes <= maxBytes) {
      const chunk = await this.next(until);
      if (chunk === 'stalled') return { kind: 'stalled' };
      if (chunk === null) {
        const start = packStart(byteChunks(this.parts), parsed);
        if (start.status === 'invalid') return { kind: 'invalid', reason: start.reason };
        if (start.offset === null) return { kind: 'read', pack: null };
        this.packView = byteChunks(chunksFrom(this.parts, start.offset));
        return { kind: 'read', pack: this.packView };
      }
      this.bytes += chunk.length;
      if (!this.appendBlocks(chunk)) return { kind: 'busy' };
    }
    return { kind: 'too-large' };
  }

  /** Stop reading the client: a push refused or answered before its body ended. */
  cancel(): void {
    this.dropPackView();
    if (!this.ended) this.reader.cancel().catch(() => {});
  }

  /**
   * The body for the upstream: every byte read, in order, then the rest of
   * the client's stream as it arrives. Each held part goes back to the budget
   * once the upstream asks for the next one. While the gate holds bytes, the
   * upstream has UPLOAD_DEADLINE_MS to take them all; past it `signal` aborts.
   */
  forward(): { body: ReadableStream<Uint8Array>; signal: AbortSignal } {
    const abort = new AbortController();
    this.dropPackView();
    if (this.lease.held > 0) {
      const ms = deadlines.uploadMs;
      this.uploadTimer = setTimeout(() => abort.abort(new Error(`the upstream did not take the push within ${ms} ms`)), ms);
    }
    let index = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (this.released) return controller.error(new Error('the push ended'));
          // The upstream asks for more: the part before is taken.
          if (index > 0) this.giveBack(index - 1);
          if (index < this.parts.length) {
            controller.enqueue(this.parts[index]!);
            index += 1;
            return;
          }
          clearTimeout(this.uploadTimer);
          const result = await (this.pending ?? this.reader.read());
          this.pending = null;
          if (result.done) {
            this.ended = true;
            controller.close();
          } else if (result.value) {
            controller.enqueue(result.value);
          }
        },
        cancel: (reason) => {
          if (!this.ended) this.reader.cancel(reason).catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    return { body, signal: abort.signal };
  }

  /** Give every byte back to the budget, stop the reads and the deadlines, drop the blocks. A second call does nothing. */
  release(): void {
    if (this.released) return;
    this.released = true;
    clearTimeout(this.uploadTimer);
    this.lease.release();
    this.parts.length = 0;
    this.charges.length = 0;
    this.head = EMPTY;
    this.rest = EMPTY;
    this.block = null;
    this.cancel();
  }

  /** The next chunk, null at the end, 'stalled' past `until` or when the stream fails. */
  private async next(until: number): Promise<Next> {
    if (this.ended) return null;
    const ms = until - Date.now();
    if (ms <= 0) return 'stalled';
    const pending = this.pending ?? this.reader.read();
    if (!this.pending) {
      this.pending = pending;
      // Kept for `forward` when a deadline wins: never an unhandled rejection.
      pending.catch(() => {});
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'stalled'>((resolve) => {
      timer = setTimeout(() => resolve('stalled'), ms);
    });
    try {
      const result = await Promise.race([pending, late]);
      if (result === 'stalled') return 'stalled';
      this.pending = null;
      if (result.done) {
        this.ended = true;
        return null;
      }
      return result.value ?? EMPTY;
    } catch {
      return 'stalled';
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Copy `chunk` into blocks, each taken from the budget before it is made.
   * False when the budget is spent: the rest of the chunk (at most one chunk,
   * not counted) is kept as it came, so a push forwarded unchecked loses no
   * byte.
   */
  private appendBlocks(chunk: Uint8Array): boolean {
    let from = 0;
    while (from < chunk.length) {
      if (!this.block || this.blockFill === this.block.length) {
        const size = Math.min(Math.max(this.blockBytes, PACK_BLOCK_MIN_BYTES), PACK_BLOCK_MAX_BYTES);
        if (!this.lease.take(size)) {
          this.parts.push(chunk.subarray(from));
          this.charges.push(0);
          return false;
        }
        this.block = new Uint8Array(size);
        this.blockFill = 0;
        this.blockBytes += size;
        this.parts.push(EMPTY);
        this.charges.push(size);
      }
      const n = Math.min(chunk.length - from, this.block.length - this.blockFill);
      this.block.set(chunk.subarray(from, from + n), this.blockFill);
      this.blockFill += n;
      from += n;
      this.parts[this.parts.length - 1] = this.block.subarray(0, this.blockFill);
    }
    return true;
  }

  /** The upstream took part `index`: its budget goes back, and the gate drops it. */
  private giveBack(index: number): void {
    if (index >= this.parts.length) return;
    this.lease.give(this.charges[index]!);
    this.charges[index] = 0;
    this.parts[index] = EMPTY;
  }

  /** The check no longer reads the pack: empty its list in place, so a check still running holds no block. */
  private dropPackView(): void {
    if (this.packView) this.packView.chunks.length = 0;
    this.packView = null;
  }
}

/** Where the pack of a whole receive-pack body starts, or why the body is invalid. */
type PackStart =
  /** The offset of the pack, or null when the body carries none. */
  | { status: 'ok'; offset: number | null }
  /** The push-option section is not whole pkt-lines that end with a flush-pkt within its bound. */
  | { status: 'invalid'; reason: string };

/**
 * Where the pack of a whole receive-pack body starts: after the command
 * section and, when the commands ask for `push-options`, after the
 * push-option section and its flush-pkt. Each push-option header goes through
 * `pktLineLength` (receive-pack.ts), the rule the command section follows: 4
 * hex digits, `0000` ends the section, a length of 1 to 3 is invalid. Each
 * step advances at least 4 bytes, and no header is read past
 * `MAX_PUSH_OPTION_SECTION_BYTES` from the section's start: the walk takes at
 * most 262,144 steps, however long the body. A malformed header ends the walk
 * at once; a section past that bound, or a body that ends inside the section,
 * is invalid too. Bytes after the section that do not start with the `PACK`
 * signature are no pack.
 */
function packStart(body: ByteChunks, parsed: ParsedCommands): PackStart {
  const at = new ChunkCursor(body);
  let offset = parsed.commandBytes;
  if (parsed.capabilities.includes('push-options')) {
    const end = parsed.commandBytes + MAX_PUSH_OPTION_SECTION_BYTES;
    for (;;) {
      if (offset + 4 > end) return { status: 'invalid', reason: 'push-option section is implausibly large' };
      if (offset + 4 > body.length) return { status: 'invalid', reason: 'truncated push-option section' };
      const length = pktLineLength(at.range(offset, offset + 4), 0);
      if (length === null) return { status: 'invalid', reason: 'malformed pkt-line length' };
      if (length === 0) {
        offset += 4;
        break;
      }
      offset += length;
    }
  }
  if (offset + 4 > body.length) return { status: 'ok', offset: null };
  const signature = Buffer.from(at.range(offset, offset + 4)).toString('latin1');
  return { status: 'ok', offset: signature === 'PACK' ? offset : null };
}
