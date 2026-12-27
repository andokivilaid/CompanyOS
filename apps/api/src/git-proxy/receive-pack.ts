/**
 * git `receive-pack` request parsing + response encoding — pure, no I/O.
 *
 * A push body is:
 *
 *   <pkt-line command>*  flush-pkt  [push-options section]  [PACK…]
 *
 * where each command is
 *
 *   <old-sha> SP <new-sha> SP <refname> [NUL SP-separated-capabilities] LF
 *
 * The commands are the ONLY part the proxy needs in order to decide whether a
 * push is allowed: they name every ref the push would move, and (via all-zero
 * SHAs) whether each is a create or a delete. They sit in the first few hundred
 * bytes, ahead of the pack — measured 158 bytes for a one-ref push against
 * git 2.39.1 — so the proxy can buffer that prefix, decide, and either refuse
 * before a single pack byte is uploaded or replay the prefix and stream the
 * rest through untouched.
 *
 * Three protocol details are load-bearing and each was verified against a real
 * `git push` (see receive-pack.test.ts for the captured bytes):
 *
 *  1. A pkt-line's 4-hex length counts BYTES, including the 4 length bytes
 *     themselves. Using a JS string length instead corrupts the frame the
 *     moment a reason contains a non-ASCII character, and git dies with
 *     `protocol error: bad line length character`.
 *  2. When the client advertised `side-band-64k` — git does, unconditionally,
 *     since 2.x — the RESPONSE must be sideband-framed: the report-status
 *     pkt-lines are payload on band 1, wrapped in outer pkt-lines of at most
 *     65,520 bytes. Sending the report raw makes git read its first payload
 *     byte as a band number and abort with `protocol error: bad band #117`.
 *  3. git does NOT gzip a receive-pack request body (it gzips upload-pack
 *     requests only), so the command section is readable directly. A body that
 *     nonetheless arrives content-encoded is refused rather than guessed at.
 */

/** One ref update a push is asking the server to perform. */
export interface RefUpdate {
  /** Ref the client believes is current; all zeros when creating the ref. */
  oldSha: string;
  /** Ref the client wants to write; all zeros when deleting the ref. */
  newSha: string;
  /** Fully-qualified ref name, e.g. `refs/heads/main`. */
  ref: string;
}

export type ReceivePackParse =
  | { status: 'ok'; updates: RefUpdate[]; capabilities: string[]; commandBytes: number }
  /** The buffer does not yet contain a complete command section. */
  | { status: 'need-more' }
  | { status: 'invalid'; reason: string };

/** SHA-1 (40) and SHA-256 (64) object ids both appear in the wild. */
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function isZeroSha(sha: string): boolean {
  return /^0+$/.test(sha) && SHA_RE.test(sha);
}

/** A create sets a ref that did not exist. */
export function isCreate(update: RefUpdate): boolean {
  return isZeroSha(update.oldSha);
}

/** A delete removes the ref entirely (`git push origin :branch`). */
export function isDelete(update: RefUpdate): boolean {
  return isZeroSha(update.newSha);
}

/** The value of one ASCII hex digit, or -1 for any other byte. */
function hexDigit(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  return -1;
}

/**
 * The length of the pkt-line whose 4-byte header starts at `offset`. The caller
 * checks that the 4 bytes are in `buf`. 0 is a flush-pkt. Any other length is
 * the whole line in bytes, header included, so it is at least 4. Null when the
 * header is not 4 hex digits, or when it names a length of 1 to 3.
 *
 * Every pkt-line reader in this module takes its lengths from here and moves
 * its cursor by the length, or by 4 for a flush-pkt. Each step advances at
 * least 4 bytes, so every walk ends within its input. The digits are read as
 * bytes: no string is built per line.
 */
export function pktLineLength(buf: Uint8Array, offset: number): number | null {
  let length = 0;
  for (let i = offset; i < offset + 4; i += 1) {
    const digit = hexDigit(buf[i]!);
    if (digit < 0) return null;
    length = length * 16 + digit;
  }
  return length === 0 || length >= 4 ? length : null;
}

/**
 * Parse the command section at the head of a receive-pack request body.
 *
 * Returns `need-more` while the buffer is still short of the terminating
 * flush-pkt, so a caller can keep reading from the request stream. Callers MUST
 * bound how long they are willing to wait — see `MAX_COMMAND_SECTION_BYTES`.
 * A caller that reads the body in chunks uses `ReceivePackCommandParser`.
 */
export function parseReceivePackCommands(buf: Uint8Array): ReceivePackParse {
  return new ReceivePackCommandParser().push(buf);
}

/**
 * The command section of a receive-pack body, parsed as the body arrives.
 * `push` adds one chunk and parses only the pkt-lines that chunk completes, so
 * each line is parsed once. The bytes live in one buffer that doubles as it
 * fills. A section that arrives in many small chunks costs time linear in its
 * length, the same as one that arrives whole. After every chunk the answer is
 * the one `parseReceivePackCommands` gives for all the bytes pushed so far.
 */
export class ReceivePackCommandParser {
  private bytes = new Uint8Array(0);
  private length = 0;
  /** Where the next pkt-line starts. Every line before it is parsed. */
  private offset = 0;
  private readonly updates: RefUpdate[] = [];
  private capabilities: string[] = [];
  /** The answer once it is `ok` or `invalid`: later bytes do not change it. */
  private settled: ReceivePackParse | null = null;

  push(chunk: Uint8Array): ReceivePackParse {
    if (this.settled) return this.settled;
    if (this.length + chunk.length > this.bytes.length) {
      const grown = new Uint8Array(Math.max(this.length + chunk.length, 2 * this.bytes.length));
      grown.set(this.bytes.subarray(0, this.length));
      this.bytes = grown;
    }
    this.bytes.set(chunk, this.length);
    this.length += chunk.length;
    const parsed = this.parseNewLines();
    if (parsed.status !== 'need-more') this.settled = parsed;
    return parsed;
  }

  /** The bytes pushed so far, as a view of the parser's buffer: never a copy. */
  received(): Uint8Array {
    return this.bytes.subarray(0, this.length);
  }

  private parseNewLines(): ReceivePackParse {
    const buf = this.bytes.subarray(0, this.length);
    for (;;) {
      const offset = this.offset;
      if (offset + 4 > buf.length) return { status: 'need-more' };
      const length = pktLineLength(buf, offset);
      if (length === null) return { status: 'invalid', reason: 'malformed pkt-line length' };
      // flush-pkt terminates the command section.
      if (length === 0) return { status: 'ok', updates: this.updates, capabilities: this.capabilities, commandBytes: offset + 4 };
      if (offset + length > buf.length) return { status: 'need-more' };
      this.offset = offset + length;
      const invalid = this.parseLine(latin1(buf, offset + 4, offset + length));
      if (invalid) return { status: 'invalid', reason: invalid };
    }
  }

  /** Parse one command line's payload: null when it is valid, else the reason it is not. */
  private parseLine(line: string): string | null {
    let payload = line;
    // Capabilities ride on the first command only, after a NUL.
    const nul = payload.indexOf('\0');
    if (nul >= 0) {
      this.capabilities = payload
        .slice(nul + 1)
        .replace(/\n$/, '')
        .split(' ')
        .filter(Boolean);
      payload = payload.slice(0, nul);
    }
    payload = payload.replace(/\n$/, '');

    // A SHALLOW client (git send-pack from a `--depth` clone) prefixes the
    // command section with one `shallow <sha>` line per shallow boundary,
    // ahead of the ref commands. Captured from a real `git push` out of a
    // `--depth 2` clone:
    //
    //   shallow 7e999ac2…\n
    //   0000000… 98e0f50… refs/heads/controller\0 report-status-v2 side-band-64k …\n
    //   0000
    //
    // These are not ref updates. They are replayed to the upstream untouched
    // (the caller forwards the buffered prefix), so they must be skipped here
    // rather than parsed — otherwise a shallow push is rejected as a malformed
    // command and the client gets a misleading `HTTP 400` / `Everything
    // up-to-date` instead of a real push.
    if (payload.startsWith('shallow ')) {
      return SHA_RE.test(payload.slice('shallow '.length)) ? null : 'malformed shallow line in receive-pack command';
    }

    // `<old> SP <new> SP <ref>` — split on the first two spaces only, since a
    // ref name itself can never contain a space (git forbids it).
    const first = payload.indexOf(' ');
    const second = first < 0 ? -1 : payload.indexOf(' ', first + 1);
    if (first < 0 || second < 0) return 'malformed receive-pack command';
    const oldSha = payload.slice(0, first);
    const newSha = payload.slice(first + 1, second);
    const ref = payload.slice(second + 1);
    if (!SHA_RE.test(oldSha) || !SHA_RE.test(newSha)) return 'malformed object id in receive-pack command';
    if (!ref.startsWith('refs/')) return 'receive-pack command names an unqualified ref';
    this.updates.push({ oldSha, newSha, ref });
    return null;
  }
}

/**
 * How much of a request body we will buffer looking for the flush-pkt that ends
 * the command section. A one-ref push is ~160 bytes and each extra ref adds
 * ~100; 1 MiB is >10k refs, far past any real push, and bounds the memory a
 * hostile client can make the proxy hold.
 */
export const MAX_COMMAND_SECTION_BYTES = 1024 * 1024;

/**
 * The bytes a push-option section may hold, its flush-pkt included: 1 MiB, the
 * command section's bound. git sends one pkt-line per `git push -o` option, so
 * a real section holds a few hundred bytes.
 */
export const MAX_PUSH_OPTION_SECTION_BYTES = 1024 * 1024;

/** Encode one pkt-line from raw bytes. The length prefix counts BYTES. */
export function pktLineBytes(body: Uint8Array): Uint8Array {
  const header = Buffer.from((body.length + 4).toString(16).padStart(4, '0'), 'ascii');
  return Buffer.concat([header, Buffer.from(body)]);
}

/** Encode one pkt-line. The length prefix counts BYTES — see the header note. */
export function pktLine(payload: string): Uint8Array {
  return pktLineBytes(Buffer.from(payload, 'utf8'));
}

const FLUSH_PKT = Buffer.from('0000', 'ascii');

/** The band of the report in a sideband answer: band 2 carries progress, band 3 a fatal error. */
const BAND_PRIMARY = Buffer.from([0x01]);

/** git's two sidebands for a response. */
export type Sideband = 'side-band-64k' | 'side-band';

/**
 * The largest pkt-line, its 4 length bytes included, each sideband carries:
 * git's `LARGE_PACKET_MAX` and `DEFAULT_PACKET_MAX`.
 */
const SIDEBAND_PACKET_MAX: Record<Sideband, number> = { 'side-band-64k': 65520, 'side-band': 1000 };

/** Per-ref outcome for a report-status response. */
export interface RefReport {
  ref: string;
  /** Absent = accepted; present = rejected with this (ASCII, single-line) reason. */
  reason?: string;
}

/**
 * Build a `application/x-git-receive-pack-result` body reporting the outcome of
 * every command, without any of them having been performed.
 *
 * git renders a rejected ref as
 *   ` ! [remote rejected] main -> main (<reason>)`
 * and exits non-zero — the same shape a server-side hook rejection produces, so
 * a refusal reads as a policy decision rather than a broken transport.
 */
export function encodeReportStatus(reports: RefReport[], opts: { sideband: Sideband | null }): Uint8Array {
  const lines: Uint8Array[] = [pktLine('unpack ok\n')];
  for (const report of reports) {
    lines.push(
      report.reason
        ? pktLine(`ng ${report.ref} ${sanitizeReason(report.reason)}\n`)
        : pktLine(`ok ${report.ref}\n`),
    );
  }
  lines.push(FLUSH_PKT);
  const inner = Buffer.concat(lines);
  if (!opts.sideband) return inner;
  // Band 1 = primary payload. The band byte PREFIXES the payload INSIDE each
  // outer pkt-line; omitting it is what makes git abort with
  // `protocol error: bad band #<first payload byte>`. Built at the byte level
  // because a latin1 -> utf8 round-trip through a string would corrupt any byte
  // >= 0x80. A report of a few hundred refused refs is larger than one packet,
  // so the report is cut into packets of the negotiated size, as git's own
  // `send_sideband` cuts it. git joins the band-1 payloads in order, so a cut
  // may fall anywhere, inside a line too.
  const payloadMax = SIDEBAND_PACKET_MAX[opts.sideband] - 5; // 4 length bytes and the band byte
  const packets: Uint8Array[] = [];
  for (let offset = 0; offset < inner.length; offset += payloadMax) {
    packets.push(pktLineBytes(Buffer.concat([BAND_PRIMARY, inner.subarray(offset, offset + payloadMax)])));
  }
  packets.push(FLUSH_PKT);
  return Buffer.concat(packets);
}

/** The sideband the client negotiated for the response, or null for none. `side-band-64k` wins over `side-band`, as in git. */
export function negotiatedSideband(capabilities: readonly string[]): Sideband | null {
  if (capabilities.includes('side-band-64k')) return 'side-band-64k';
  if (capabilities.includes('side-band')) return 'side-band';
  return null;
}

/** True when the client negotiated a sideband channel for the response. */
export function wantsSideband(capabilities: readonly string[]): boolean {
  return negotiatedSideband(capabilities) !== null;
}

/** The pkt-lines of `buf`: payloads, and `null` for each flush-pkt. Null when `buf` is not whole pkt-lines. */
function pktLinesOf(buf: Uint8Array): Array<Uint8Array | null> | null {
  const lines: Array<Uint8Array | null> = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 4 > buf.length) return null;
    const length = pktLineLength(buf, offset);
    if (length === null) return null;
    if (length === 0) {
      lines.push(null);
      offset += 4;
      continue;
    }
    // `pktLineLength` refuses a delimiter and a response end (1 and 2). An
    // empty line (4) has no place in a report either.
    if (length < 5 || offset + length > buf.length) return null;
    lines.push(buf.subarray(offset + 4, offset + length));
    offset += length;
  }
  return lines;
}

/** The payloads before the one flush-pkt that must end `lines`. Null when the flush is missing or not last. */
function beforeFinalFlush(lines: Array<Uint8Array | null> | null): Uint8Array[] | null {
  if (!lines || lines.length === 0 || lines.indexOf(null) !== lines.length - 1) return null;
  return lines.slice(0, -1) as Uint8Array[];
}

/**
 * The refs an upstream's receive-pack answer reports as updated: each
 * `ok <ref>` of a report-status whose pack unpacked (`unpack ok`). The
 * answer is sideband-framed when the client asked for it (`wantsSideband`):
 * band 1 carries the report, band 2 progress, band 3 a fatal error.
 *
 * Null when the answer cannot be read as one report: broken framing, a band
 * 3 error, no `unpack ok`, an unknown line. The caller then takes no ref as
 * updated. A `report-status-v2` ref followed by `option` lines is left out:
 * a hook changed that update, so the ref did not move as the command said.
 */
export function acceptedRefsOf(answer: Uint8Array, opts: { sideband: boolean }): Set<string> | null {
  let report = answer;
  if (opts.sideband) {
    const packets = beforeFinalFlush(pktLinesOf(answer));
    if (!packets) return null;
    const primary: Uint8Array[] = [];
    for (const packet of packets) {
      if (packet[0] === 1) primary.push(packet.subarray(1));
      else if (packet[0] !== 2) return null;
    }
    report = Buffer.concat(primary);
  }
  const lines = beforeFinalFlush(pktLinesOf(report));
  if (!lines) return null;
  const text = lines.map((line) => latin1(line, 0, line.length).replace(/\n$/, ''));
  if (text[0] !== 'unpack ok') return null;
  const accepted = new Set<string>();
  let lastOk: string | null = null;
  for (const line of text.slice(1)) {
    if (line.startsWith('ok ')) {
      lastOk = line.slice('ok '.length);
      accepted.add(lastOk);
    } else if (line.startsWith('ng ')) {
      lastOk = null;
    } else if (line.startsWith('option ') && lastOk) {
      accepted.delete(lastOk);
    } else {
      return null;
    }
  }
  return accepted;
}

/** The longest refusal reason git shows: a longer one is cut (`sanitizeReason`). */
export const MAX_REASON_CHARS = 200;

/**
 * git accepts any single-line reason and prints it verbatim in parentheses.
 * Strip anything that would break the pkt-line framing or the report grammar.
 */
function sanitizeReason(reason: string): string {
  return (
    reason
      .replace(/[\r\n\0]/g, ' ')
      // Non-ASCII would still frame correctly (pktLine counts bytes) but renders
      // unpredictably across terminals; keep refusals plain.
      .replace(/[^\x20-\x7e]/g, '')
      .trim()
      .slice(0, MAX_REASON_CHARS) || 'rejected'
  );
}

function latin1(buf: Uint8Array, start: number, end: number): string {
  return Buffer.from(buf.buffer, buf.byteOffset + start, end - start).toString('latin1');
}
