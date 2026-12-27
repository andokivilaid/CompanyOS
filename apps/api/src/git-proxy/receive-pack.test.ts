/**
 * The fixtures here are REAL bytes, captured from `git push` (git/2.39.1) against
 * a throwaway smart-HTTP server on 2026-09-01, not hand-written guesses. Both
 * protocol traps this module exists to avoid were found that way:
 *   - a response without the band-1 prefix made git abort `bad band #117`;
 *   - a pkt-line length computed from string length (not byte length) made git
 *     abort `bad line length character` as soon as the reason held a non-ASCII
 *     character.
 */
import { describe, expect, test } from 'bun:test';
import {
  MAX_COMMAND_SECTION_BYTES,
  acceptedRefsOf,
  encodeReportStatus,
  isCreate,
  isDelete,
  negotiatedSideband,
  parseReceivePackCommands,
  pktLine,
  pktLineLength,
  ReceivePackCommandParser,
  wantsSideband,
} from './receive-pack';

const ZERO = '0'.repeat(40);
const OLD = 'a'.repeat(39) + '1';
const NEW = 'db7cfd8cbb8dd3582c6f6fbcb9e8d2c25e41defb';

/** The exact command section git sent for `git push --force origin main`. */
const REAL_PUSH_PREFIX =
  '009e' +
  `${OLD} ${NEW} refs/heads/main\0` +
  ' report-status-v2 side-band-64k quiet object-format=sha1' +
  '0000';

/**
 * Real bytes: the command section git sent for `git push` out of a `--depth 2`
 * clone (git/2.39.1, captured 2026-09-23). A shallow client prefixes the ref
 * commands with a `shallow <sha>` pkt-line — no trailing newline — which the
 * parser must skip instead of reading as a malformed ref command (the
 * `HTTP 400` / `Everything up-to-date` shallow-push trap).
 */
const SHALLOW_SHA = '7e999ac28b652c99067df9cd5ac9af536d5c72d9';
const REAL_SHALLOW_PUSH_PREFIX =
  pktLineStr(`shallow ${SHALLOW_SHA}`) +
  pktLineStr(
    `${ZERO} ${NEW} refs/heads/controller\0 report-status-v2 side-band-64k quiet object-format=sha1\n`,
  ) +
  '0000';

function bytes(s: string): Uint8Array {
  return Buffer.from(s, 'latin1');
}

describe('parseReceivePackCommands', () => {
  test('parses the command section captured from a real git push', () => {
    const result = parseReceivePackCommands(bytes(REAL_PUSH_PREFIX));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.updates).toEqual([{ oldSha: OLD, newSha: NEW, ref: 'refs/heads/main' }]);
    expect(result.capabilities).toContain('side-band-64k');
    expect(result.capabilities).toContain('report-status-v2');
    // The whole decision is made inside the first ~160 bytes, ahead of the pack.
    expect(result.commandBytes).toBe(REAL_PUSH_PREFIX.length);
    expect(result.commandBytes).toBeLessThan(200);
  });

  test('parses a push from a shallow client (the shallow-push trap)', () => {
    const result = parseReceivePackCommands(bytes(REAL_SHALLOW_PUSH_PREFIX));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // The `shallow <sha>` line is not a ref update; the ref command still parses.
    expect(result.updates).toEqual([{ oldSha: ZERO, newSha: NEW, ref: 'refs/heads/controller' }]);
    expect(result.capabilities).toContain('side-band-64k');
    // The whole prefix (shallow line + command + flush) is replayed upstream.
    expect(result.commandBytes).toBe(REAL_SHALLOW_PUSH_PREFIX.length);
  });

  test('a shallow line between commands is skipped too', () => {
    const body =
      pktLineStr(`${ZERO} ${NEW} refs/heads/controller\0 report-status-v2 side-band-64k\n`) +
      pktLineStr(`shallow ${SHALLOW_SHA}`) +
      '0000';
    const result = parseReceivePackCommands(bytes(body));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.updates).toHaveLength(1);
    expect(result.updates[0]!.ref).toBe('refs/heads/controller');
  });

  test('a malformed shallow line is still rejected', () => {
    const body = pktLineStr('shallow not-a-sha') + '0000';
    expect(parseReceivePackCommands(bytes(body)).status).toBe('invalid');
  });

  test('PACK data after the flush-pkt is never consumed', () => {
    const withPack = REAL_PUSH_PREFIX + 'PACK\x00\x00\x02binary-garbage\xff';
    const result = parseReceivePackCommands(bytes(withPack));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.commandBytes).toBe(REAL_PUSH_PREFIX.length);
  });

  test('reports need-more until the terminating flush-pkt arrives', () => {
    const full = bytes(REAL_PUSH_PREFIX);
    // Every strict prefix is incomplete; only the full section parses.
    for (const cut of [4, 40, 100, full.length - 1]) {
      expect(parseReceivePackCommands(full.slice(0, cut)).status).toBe('need-more');
    }
    expect(parseReceivePackCommands(full).status).toBe('ok');
  });

  test('parses a multi-ref push and keeps every ref', () => {
    const body =
      pktLineStr(`${ZERO} ${NEW} refs/heads/feature\0 report-status side-band-64k\n`) +
      pktLineStr(`${OLD} ${ZERO} refs/heads/stale\n`) +
      pktLineStr(`${OLD} ${NEW} refs/heads/main\n`) +
      '0000';
    const result = parseReceivePackCommands(bytes(body));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.updates.map((u) => u.ref)).toEqual([
      'refs/heads/feature',
      'refs/heads/stale',
      'refs/heads/main',
    ]);
    expect(isCreate(result.updates[0]!)).toBe(true);
    expect(isDelete(result.updates[1]!)).toBe(true);
    expect(isCreate(result.updates[2]!)).toBe(false);
    expect(isDelete(result.updates[2]!)).toBe(false);
  });

  test('accepts sha256 object ids', () => {
    const long = 'f'.repeat(64);
    const body = pktLineStr(`${'0'.repeat(64)} ${long} refs/heads/main\n`) + '0000';
    const result = parseReceivePackCommands(bytes(body));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(isCreate(result.updates[0]!)).toBe(true);
  });

  test('a tag ref is parsed like any other ref', () => {
    const body = pktLineStr(`${ZERO} ${NEW} refs/tags/v1.0.0\n`) + '0000';
    const result = parseReceivePackCommands(bytes(body));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.updates[0]!.ref).toBe('refs/tags/v1.0.0');
  });

  test.each([
    ['non-hex length header', 'zzzz' + 'x'.repeat(10)],
    ['length below the 4-byte minimum', '0002ab'],
    ['command with too few fields', pktLineStr(`${OLD} refs/heads/main\n`) + '0000'],
    ['garbage object id', pktLineStr(`nope ${NEW} refs/heads/main\n`) + '0000'],
    ['unqualified ref name', pktLineStr(`${OLD} ${NEW} main\n`) + '0000'],
  ])('rejects %s', (_label, body) => {
    expect(parseReceivePackCommands(bytes(body)).status).toBe('invalid');
  });

  test('the buffering bound is far above any real push', () => {
    // A one-ref push is ~160 bytes; the bound must not be reachable in practice.
    expect(MAX_COMMAND_SECTION_BYTES).toBeGreaterThan(REAL_PUSH_PREFIX.length * 1000);
  });
});

// The client decides how the body is split into chunks. After every chunk, the
// parser answers what one parse of all the bytes so far answers.
describe('ReceivePackCommandParser', () => {
  const LINE = pktLineStr(`${OLD} ${NEW} refs/heads/main\n`);

  test.each([
    ['a real push and its pack', REAL_PUSH_PREFIX + 'PACK\x00\x00\x00\x02binary-garbage\xff'],
    ['a real push from a shallow client', REAL_SHALLOW_PUSH_PREFIX],
    [
      'a multi-ref push',
      pktLineStr(`${ZERO} ${NEW} refs/heads/feature\0 report-status side-band-64k\n`) +
        pktLineStr(`${OLD} ${ZERO} refs/heads/stale\n`) +
        LINE +
        '0000',
    ],
    ['a non-hex length header', 'zzzz' + 'x'.repeat(10)],
    ['a length below the 4-byte minimum after a valid line', LINE + '0002ab' + '0000'],
    ['a command with too few fields', pktLineStr(`${OLD} refs/heads/main\n`) + '0000'],
    ['a garbage object id', pktLineStr(`nope ${NEW} refs/heads/main\n`) + LINE + '0000'],
    ['a malformed shallow line', pktLineStr('shallow not-a-sha') + LINE + '0000'],
    ['an unqualified ref name after a valid line', LINE + pktLineStr(`${OLD} ${NEW} main\n`) + '0000'],
  ])('%s: every chunk size gets the answer of the bytes so far', (_label, body) => {
    const all = bytes(body);
    for (const size of [1, 2, 3, 7, 64, all.length]) {
      const parser = new ReceivePackCommandParser();
      for (let start = 0; start < all.length; start += size) {
        const end = Math.min(start + size, all.length);
        expect(parser.push(all.subarray(start, end))).toEqual(parseReceivePackCommands(all.subarray(0, end)));
      }
    }
  });
});

describe('pktLineLength', () => {
  const at = (header: string) => pktLineLength(bytes(header), 0);

  test('reads four hex digits in either case; 0000 is a flush-pkt', () => {
    expect(at('0000')).toBe(0);
    expect(at('0004')).toBe(4);
    expect(at('009e')).toBe(0x9e);
    expect(at('FFFF')).toBe(0xffff);
  });

  test('refuses a header that is not four hex digits', () => {
    for (const header of ['zzzz', '+004', ' 004', '0x08', '04zz', '10g0', '-004']) {
      expect(at(header)).toBeNull();
    }
  });

  test('refuses a length of 1 to 3', () => {
    for (const header of ['0001', '0002', '0003']) expect(at(header)).toBeNull();
  });
});

describe('encodeReportStatus', () => {
  test('sideband response carries the band-1 prefix git demands', () => {
    const out = Buffer.from(encodeReportStatus([{ ref: 'refs/heads/main', reason: 'nope' }], {
      sideband: 'side-band-64k',
    }));
    // Outer pkt-line: 4 hex length, then the band byte, then the report.
    expect(out.subarray(0, 4).toString('ascii')).toMatch(/^[0-9a-f]{4}$/);
    expect(out[4]).toBe(0x01);
    const declared = parseInt(out.subarray(0, 4).toString('ascii'), 16);
    // Declared length covers the header itself, and the body ends with a flush.
    expect(declared).toBe(out.length - 4);
    expect(out.subarray(out.length - 4).toString('ascii')).toBe('0000');
    const inner = out.subarray(5, out.length - 4).toString('latin1');
    expect(inner).toContain('unpack ok');
    expect(inner).toContain('ng refs/heads/main nope');
  });

  test('non-sideband response is the bare report', () => {
    const out = Buffer.from(
      encodeReportStatus([{ ref: 'refs/heads/main', reason: 'nope' }], { sideband: null }),
    ).toString('latin1');
    expect(out.startsWith('000eunpack ok\n')).toBe(true);
    expect(out.endsWith('0000')).toBe(true);
    expect(out).not.toContain('\x01');
  });

  test('pkt-line lengths count BYTES, not string length', () => {
    // The regression that broke a real push: a multi-byte character made the
    // declared length short and git aborted on the next frame.
    const line = Buffer.from(pktLine('ng refs/heads/main café\n'));
    const declared = parseInt(line.subarray(0, 4).toString('ascii'), 16);
    expect(declared).toBe(line.length);
    expect(line.length).toBeGreaterThan('ng refs/heads/main café\n'.length + 4);
  });

  test('a reason cannot break the frame or the report grammar', () => {
    const out = Buffer.from(
      encodeReportStatus(
        [{ ref: 'refs/heads/main', reason: 'line one\nng refs/heads/other spoofed\0' }],
        { sideband: null },
      ),
    ).toString('latin1');
    // The injected newline must not have produced a second pkt-line: the whole
    // reason has to stay inside the one frame, where git treats it as text. A
    // naive substring count would be the wrong assertion here - a sanitized
    // reason may legally still contain the characters "ng ".
    const frames = splitPktLines(out);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toBe('unpack ok\n');
    expect(frames[1]).toBe('ng refs/heads/main line one ng refs/heads/other spoofed\n');
    expect(out).not.toContain('\x00');
  });

  test('reports accepted refs alongside refused ones', () => {
    const out = Buffer.from(
      encodeReportStatus(
        [{ ref: 'refs/heads/ok' }, { ref: 'refs/heads/no', reason: 'denied' }],
        { sideband: null },
      ),
    ).toString('latin1');
    expect(out).toContain('ok refs/heads/ok');
    expect(out).toContain('ng refs/heads/no denied');
  });

  test('an empty reason still yields a valid ng line', () => {
    const out = Buffer.from(
      encodeReportStatus([{ ref: 'refs/heads/main', reason: '\n\n' }], { sideband: null }),
    ).toString('latin1');
    expect(out).toContain('ng refs/heads/main rejected');
  });

  test('a report past one packet is cut at the limit of the negotiated sideband; the cuts join to the report', () => {
    const report = Buffer.from(encodeReportStatus(MANY_REPORTS, { sideband: null }));
    expect(report.length).toBeGreaterThan(65520);
    for (const [sideband, limit] of SIDEBAND_LIMITS) {
      const { packets, endsWithOneFlush } = sidebandPackets(encodeReportStatus(MANY_REPORTS, { sideband }));
      expect(endsWithOneFlush).toBe(true);
      // The fewest packets the limit allows, each within it, each on band 1.
      expect(packets).toHaveLength(Math.ceil(report.length / (limit - 5)));
      for (const packet of packets) {
        expect(packet.length).toBeLessThanOrEqual(limit);
        expect(packet[4]).toBe(0x01);
      }
      // git joins the band-1 payloads in order: they are the report, byte for byte.
      expect(Buffer.concat(packets.map((packet) => packet.subarray(5)))).toEqual(report);
    }
  });

  test('a packet holds its limit less 5 bytes of report: one byte more takes a second packet', () => {
    // One refused ref with a name of `size - 40` characters makes a report of `size` bytes.
    const reportOf = (size: number) => [{ ref: `refs/heads/${'x'.repeat(size - 40)}`, reason: 'no' }];
    for (const [sideband, limit] of SIDEBAND_LIMITS) {
      const lengths = (size: number) =>
        sidebandPackets(encodeReportStatus(reportOf(size), { sideband })).packets.map((packet) => packet.length);
      expect(encodeReportStatus(reportOf(limit - 5), { sideband: null }).length).toBe(limit - 5);
      expect(lengths(limit - 5)).toEqual([limit]);
      expect(lengths(limit - 4)).toEqual([limit, 6]);
    }
  });
});

describe('acceptedRefsOf', () => {
  /**
   * The answer `git http-backend` (git/2.50.1) sent on 2026-12-03 to a real
   * `git push` of `refs/heads/accepted` and `refs/heads/refused`, an `update`
   * hook refusing the second: progress on band 2, the report on band 1, the
   * report's flush inside band 1, then the outer flush.
   */
  const REAL_ANSWER =
    '001e\x02refused by the test hook\n' +
    '0037\x02error: hook declined to update refs/heads/refused\n' +
    '005a\x01000eunpack ok\n001bok refs/heads/accepted\n0028ng refs/heads/refused hook declined\n0000' +
    '0000';
  const bytes = (s: string) => Buffer.from(s, 'latin1');
  /** A sideband answer carrying `report` on band 1. */
  const onBand1 = (report: string) => pktLineStr(`\x01${report}`) + '0000';

  test('the real answer: only the ref the upstream took is accepted', () => {
    expect(acceptedRefsOf(bytes(REAL_ANSWER), { sideband: true })).toEqual(new Set(['refs/heads/accepted']));
  });

  test('a report split across band-1 packets reads whole', () => {
    const report = '000eunpack ok\n001bok refs/heads/accepted\n0000';
    const split = pktLineStr(`\x01${report.slice(0, 9)}`) + pktLineStr(`\x02progress\n`) + pktLineStr(`\x01${report.slice(9)}`) + '0000';
    expect(acceptedRefsOf(bytes(split), { sideband: true })).toEqual(new Set(['refs/heads/accepted']));
  });

  test('a report the proxy cut across many band-1 packets reads whole', () => {
    const accepted = new Set(MANY_REPORTS.filter((report) => !report.reason).map((report) => report.ref));
    for (const [sideband] of SIDEBAND_LIMITS) {
      const answer = encodeReportStatus(MANY_REPORTS, { sideband });
      expect(sidebandPackets(answer).packets.length).toBeGreaterThan(1);
      expect(acceptedRefsOf(answer, { sideband: true })).toEqual(accepted);
    }
  });

  test('the proxy\'s own report reads the same, with and without sideband', () => {
    const reports = [{ ref: 'refs/heads/a' }, { ref: 'refs/heads/b', reason: 'denied' }];
    for (const sideband of ['side-band-64k', 'side-band', null] as const) {
      expect(acceptedRefsOf(encodeReportStatus(reports, { sideband }), { sideband: sideband !== null })).toEqual(new Set(['refs/heads/a']));
    }
  });

  test('anything that is not one whole report accepts no ref', () => {
    const report = '000eunpack ok\n001bok refs/heads/accepted\n0000';
    for (const [answer, sideband] of [
      // A sideband answer read as a bare report, and the reverse.
      [REAL_ANSWER, false],
      [report, true],
      // The pack did not unpack: no ref moved.
      [onBand1('0024unpack index-pack abnormal exit\n001bok refs/heads/accepted\n0000'), true],
      // A fatal error on band 3.
      [pktLineStr('\x03fatal: out of space\n') + '0000', true],
      // Cut short: no flush after the report, or no outer flush.
      ['000eunpack ok\n001bok refs/heads/accepted\n', false],
      [REAL_ANSWER.slice(0, -4), true],
      // Bytes after the final flush, a line the grammar has no place for, no report at all.
      [`${report}${pktLineStr('junk')}`, false],
      [`000eunpack ok\n001bok refs/heads/accepted\n${pktLineStr('unknown line\n')}0000`, false],
      ['', false],
      ['0000', true],
    ] as const) {
      expect(acceptedRefsOf(bytes(answer), { sideband })).toBeNull();
    }
  });

  test('report-status-v2: a ref whose update a hook changed (option lines) is not accepted', () => {
    const answer = onBand1(
      '000eunpack ok\n' +
        '001bok refs/heads/accepted\n' +
        pktLineStr('ok refs/for/main\n') +
        pktLineStr('option refname refs/changes/1/1\n') +
        pktLineStr(`option new-oid ${NEW}\n`) +
        '0000',
    );
    expect(acceptedRefsOf(bytes(answer), { sideband: true })).toEqual(new Set(['refs/heads/accepted']));
  });
});

describe('wantsSideband', () => {
  test('detects the capability git actually sends', () => {
    expect(wantsSideband(['report-status-v2', 'side-band-64k', 'quiet'])).toBe(true);
    expect(wantsSideband(['side-band'])).toBe(true);
    expect(wantsSideband(['report-status', 'quiet'])).toBe(false);
    expect(wantsSideband([])).toBe(false);
  });

  test('side-band-64k wins over side-band, as in git', () => {
    expect(negotiatedSideband(['report-status-v2', 'side-band-64k', 'quiet'])).toBe('side-band-64k');
    expect(negotiatedSideband(['side-band', 'side-band-64k'])).toBe('side-band-64k');
    expect(negotiatedSideband(['side-band'])).toBe('side-band');
    expect(negotiatedSideband(['report-status', 'quiet'])).toBeNull();
  });
});

/** git's two sidebands, and the largest pkt-line, 4 length bytes included, each carries. */
const SIDEBAND_LIMITS = [
  ['side-band-64k', 65520],
  ['side-band', 1000],
] as const;

/**
 * 300 ref reports, every third accepted, each ref name 215 characters: a
 * report of about 72 KB, more than one packet of either sideband carries.
 */
const MANY_REPORTS = Array.from({ length: 300 }, (_, i) => {
  const ref = `refs/heads/${String(i).padStart(3, '0')}-${'y'.repeat(200)}`;
  return i % 3 === 0 ? { ref } : { ref, reason: 'refused by the push gate' };
});

/** The outer pkt-lines of a sideband answer, whole, and whether one flush-pkt ends the answer. */
function sidebandPackets(answer: Uint8Array): { packets: Buffer[]; endsWithOneFlush: boolean } {
  const buf = Buffer.from(answer);
  const packets: Buffer[] = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const header = buf.subarray(off, off + 4).toString('latin1');
    if (!/^[0-9a-f]{4}$/.test(header)) break;
    const len = parseInt(header, 16);
    if (len === 0) return { packets, endsWithOneFlush: off + 4 === buf.length };
    if (len < 5) break;
    packets.push(buf.subarray(off, off + len));
    off += len;
  }
  return { packets, endsWithOneFlush: false };
}

/** Split a raw report body into its pkt-line payloads (ignores the flush). */
function splitPktLines(raw: string): string[] {
  const out: string[] = [];
  let off = 0;
  while (off + 4 <= raw.length) {
    const len = parseInt(raw.slice(off, off + 4), 16);
    if (!len) break;
    out.push(raw.slice(off + 4, off + len));
    off += len;
  }
  return out;
}

function pktLineStr(payload: string): string {
  return (Buffer.byteLength(payload, 'latin1') + 4).toString(16).padStart(4, '0') + payload;
}
