import { describe, expect, test } from 'bun:test';
import { TerminalQueryStripper } from '../terminal';

/** One byte per character: `\x1b` is the byte 0x1B. */
function bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function text(data: Uint8Array): string {
  let out = '';
  for (const byte of data) out += String.fromCharCode(byte);
  return out;
}

/** A deterministic generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Everything a stripper lets through for `pieces`, the held tail included. */
function strip(...pieces: string[]): string {
  const stripper = new TerminalQueryStripper();
  let out = '';
  for (const piece of pieces) out += text(stripper.push(bytes(piece)));
  return out + text(stripper.flush());
}

const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';

const QUERIES: Array<[name: string, sequence: string]> = [
  ['DSR operating status', `${ESC}[5n`],
  ['DSR cursor position', `${ESC}[6n`],
  ['DECXCPR', `${ESC}[?6n`],
  ['DEC status request ?15 n', `${ESC}[?15n`],
  ['DEC status request ?996 n (color scheme)', `${ESC}[?996n`],
  ['primary DA', `${ESC}[c`],
  ['primary DA with 0', `${ESC}[0c`],
  ['secondary DA', `${ESC}[>c`],
  ['secondary DA with 0', `${ESC}[>0c`],
  ['tertiary DA', `${ESC}[=c`],
  ['tertiary DA with 0', `${ESC}[=0c`],
  ['DECRQM for an ANSI mode', `${ESC}[4$p`],
  ['DECRQM for a private mode', `${ESC}[?2026$p`],
  ['XTVERSION', `${ESC}[>q`],
  ['XTVERSION with 0', `${ESC}[>0q`],
  ['keyboard protocol query', `${ESC}[?u`],
  ['window report 11', `${ESC}[11t`],
  ['window report 13', `${ESC}[13t`],
  ['window report 14', `${ESC}[14t`],
  ['window report 14;2', `${ESC}[14;2t`],
  ['window report 15', `${ESC}[15t`],
  ['window report 16', `${ESC}[16t`],
  ['window report 18', `${ESC}[18t`],
  ['window report 19', `${ESC}[19t`],
  ['window report 20', `${ESC}[20t`],
  ['window report 21', `${ESC}[21t`],
  ['OSC 10 query with ST', `${ESC}]10;?${ST}`],
  ['OSC 10 query with BEL', `${ESC}]10;?${BEL}`],
  ['OSC 11 query', `${ESC}]11;?${BEL}`],
  ['OSC 4 palette query', `${ESC}]4;1;?${ST}`],
  ['OSC 4 palette query for two colors', `${ESC}]4;1;?;2;?${BEL}`],
  ['OSC 52 clipboard query', `${ESC}]52;c;?${ST}`],
  ['DECRQSS', `${ESC}P$qm${ST}`],
  ['DECRQSS for DECSCUSR', `${ESC}P$q q${ST}`],
  ['XTGETTCAP', `${ESC}P+q544e;636f6c6f7273${ST}`],
  ['ENQ', '\x05'],
  ['DECID', `${ESC}Z`],
  ['XTQMODKEYS', `${ESC}[?4m`],
  ['DECREQTPARM', `${ESC}[x`],
  ['DECREQTPARM with 1', `${ESC}[1x`],
  ['XTSMGRAPHICS', `${ESC}[?2;1;0S`],
  ['DECRQPSR', `${ESC}[1$w`],
  ['DECRQCRA', `${ESC}[1;1;1;1;10;10*y`],
];

const PASSES: Array<[name: string, sequence: string]> = [
  ['SGR reset', `${ESC}[0m`],
  ['SGR colors with sub-parameters', `${ESC}[38:2::1:2:3m`],
  ['erase display', `${ESC}[2J`],
  ['cursor position', `${ESC}[10;20H`],
  ['window title with BEL', `${ESC}]0;title${BEL}`],
  ['window title with ST', `${ESC}]2;title${ST}`],
  ['a window title that is a question mark', `${ESC}]2;?${BEL}`],
  ['a window title with a ? field', `${ESC}]0;a;?;b${BEL}`],
  ['OSC 52 clipboard write', `${ESC}]52;c;aGVsbG8gd29ybGQ=${ST}`],
  ['OSC 11 color set', `${ESC}]11;rgb:00/00/00${BEL}`],
  ['OSC 4 palette set', `${ESC}]4;1;rgb:ff/00/00${ST}`],
  ['OSC 8 hyperlink with a query string', `${ESC}]8;;http://a/b?c=d${ST}`],
  ['OSC 7 with ?? in the path', `${ESC}]7;file://host/a??b${BEL}`],
  ['cursor show', `${ESC}[?25h`],
  ['mouse on', `${ESC}[?1000;1006h`],
  ['window resize', `${ESC}[8;40;120t`],
  ['title stack push and pop', `${ESC}[22;0t${ESC}[23;0t`],
  ['DSR with another parameter', `${ESC}[0n`],
  ['key modifier disable', `${ESC}[>4n`],
  ['DA with a non-zero parameter', `${ESC}[1c`],
  ['cursor shape for the Linux console', `${ESC}[?2c`],
  ['DECSTR', `${ESC}[!p`],
  ['DECSCL', `${ESC}[62;1"p`],
  ['DECSCUSR', `${ESC}[2 q`],
  ['DECLL', `${ESC}[0q`],
  ['keyboard protocol push, set and pop', `${ESC}[>1u${ESC}[=5;1u${ESC}[<1u`],
  ['restore cursor', `${ESC}[u`],
  ['modifyOtherKeys', `${ESC}[>4;2m`],
  ['scroll up', `${ESC}[2S`],
  ['DECFRA', `${ESC}[65;1;1;2;2$x`],
  ['a DCS that is not a request', `${ESC}Pq#0;2;0;0;0#0~~${ST}`],
  ['a DECRQSS answer', `${ESC}P1$r0m${ST}`],
  ['an XTGETTCAP answer', `${ESC}P1+r544e=787465726d${ST}`],
  ['APC', `${ESC}_Gf=100;AAAA${ST}`],
  ['PM', `${ESC}^note${ST}`],
  ['SOS', `${ESC}Xnote${ST}`],
  ['keypad escapes', `${ESC}=${ESC}>`],
  ['charset designation', `${ESC}(B${ESC})0`],
  ['save and restore cursor', `${ESC}7${ESC}8`],
  ['RIS', `${ESC}c`],
  ['UTF-8 text', 'caf\xc3\xa9 \xe2\x82\xac \xf0\x9f\x98\x80'],
  ['C0 controls', '\r\n\t\b\x07\x00'],
  ['a literal question mark', 'what? 5n [6n ]10;?'],
];

describe('TerminalQueryStripper removes requests', () => {
  for (const [name, sequence] of QUERIES) {
    test(`${name} is removed`, () => {
      expect(strip(sequence)).toBe('');
      expect(strip(`ab${sequence}cd`)).toBe('abcd');
    });
  }

  test('two requests in a row are both removed, and the sequence between them stays', () => {
    expect(strip(`${ESC}[6n${ESC}[1m${ESC}[c`)).toBe(`${ESC}[1m`);
    expect(strip(`${ESC}]11;?${BEL}${ESC}]10;?${ST}x`)).toBe('x');
  });

  test('a request after an aborted sequence is removed', () => {
    expect(strip(`${ESC}[1;2${ESC}[6n`)).toBe(`${ESC}[1;2`);
    expect(strip(`${ESC}]0;title${ESC}[6n`)).toBe(`${ESC}]0;title`);
    expect(strip(`${ESC}${ESC}[6n`)).toBe(ESC);
  });

  test('ENQ inside a string payload is part of the string and stays', () => {
    expect(strip(`${ESC}]0;a\x05b${BEL}`)).toBe(`${ESC}]0;a\x05b${BEL}`);
    expect(strip(`${ESC}_a\x05b${ST}`)).toBe(`${ESC}_a\x05b${ST}`);
  });

  test('ENQ inside an escape or a CSI is removed, because a terminal runs it there', () => {
    expect(strip(`${ESC}[1\x05m`)).toBe(`${ESC}[1m`);
    expect(strip(`${ESC}\x05[1m`)).toBe(`${ESC}[1m`);
  });

  test('a request that CAN or SUB aborts is removed with the abort byte', () => {
    expect(strip(`a${ESC}P$qm\x18b`)).toBe('ab');
    expect(strip(`a${ESC}]11;?;\x1ab`)).toBe('ab');
  });
});

describe('TerminalQueryStripper passes everything else through', () => {
  for (const [name, sequence] of PASSES) {
    test(`${name} passes byte-identical`, () => {
      expect(strip(sequence)).toBe(sequence);
      expect(strip(`ab${sequence}cd`)).toBe(`ab${sequence}cd`);
    });
  }

  test('every passing sequence in one stream passes byte-identical, in any split', () => {
    const stream = PASSES.map(([, sequence]) => sequence).join('text');
    expect(strip(stream)).toBe(stream);
    for (let cut = 0; cut <= stream.length; cut++) {
      expect([cut, strip(stream.slice(0, cut), stream.slice(cut))]).toEqual([cut, stream]);
    }
  });

  test('a CSI that CAN or SUB aborts passes with the abort byte', () => {
    expect(strip(`${ESC}[6\x18n`)).toBe(`${ESC}[6\x18n`);
    expect(strip(`${ESC}[6\x1an`)).toBe(`${ESC}[6\x1an`);
  });

  test('a 100 KiB clipboard write passes byte-identical', () => {
    const write = `${ESC}]52;c;${'QUJD'.repeat(25 * 1024)}${ST}`;
    expect(strip(write)).toBe(write);
    expect(strip(write.slice(0, 5000), write.slice(5000))).toBe(write);
  });

  test('a 1 MiB chunk of plain text passes byte-identical', () => {
    const data = new Uint8Array(1024 * 1024).fill(0x61);
    const out = new TerminalQueryStripper().push(data);
    expect(out.length).toBe(data.length);
    expect(out.every((byte) => byte === 0x61)).toBe(true);
  });
});

describe('TerminalQueryStripper streaming', () => {
  test('every request split at every byte position is still removed', () => {
    for (const [name, sequence] of QUERIES) {
      const stream = `ab${sequence}cd`;
      for (let cut = 0; cut <= stream.length; cut++) {
        expect([name, cut, strip(stream.slice(0, cut), stream.slice(cut))]).toEqual([name, cut, 'abcd']);
      }
    }
  });

  test('every request fed one byte at a time is still removed', () => {
    for (const [name, sequence] of QUERIES) {
      expect([name, strip(...`ab${sequence}cd`.split(''))]).toEqual([name, 'abcd']);
    }
  });

  test('an incomplete trailing sequence is held back until the next push', () => {
    const stripper = new TerminalQueryStripper();
    expect(text(stripper.push(bytes(`ab${ESC}`)))).toBe('ab');
    expect(text(stripper.push(bytes('[')))).toBe('');
    expect(text(stripper.push(bytes('1;3')))).toBe('');
    expect(text(stripper.push(bytes('1mcd')))).toBe(`${ESC}[1;31mcd`);
    expect(text(stripper.flush())).toBe('');
  });

  test('an incomplete OSC is held back, and passes whole when it ends without a request', () => {
    const stripper = new TerminalQueryStripper();
    expect(text(stripper.push(bytes(`${ESC}]11;rgb:00`)))).toBe('');
    expect(text(stripper.push(bytes(`/00/00${ESC}`)))).toBe('');
    expect(text(stripper.push(bytes('\\x')))).toBe(`${ESC}]11;rgb:00/00/00${ST}x`);
  });

  test('a string that cannot be a request streams without being held', () => {
    const stripper = new TerminalQueryStripper();
    expect(text(stripper.push(bytes(`${ESC}]0;long ti`)))).toBe(`${ESC}]0;long ti`);
    expect(text(stripper.push(bytes(`${ESC}_Gpay`)))).toBe(`${ESC}_Gpay`);
    expect(text(stripper.push(bytes(`${ESC}Pqsix`)))).toBe(`${ESC}Pqsix`);
  });

  test('an OSC with no request field in its first 4 KiB stops being held and streams', () => {
    const stripper = new TerminalQueryStripper();
    const head = `${ESC}]52;c;${'QUJD'.repeat(2000)}`;
    expect(text(stripper.push(bytes(head)))).toBe(head);
    expect(text(stripper.push(bytes('QUJD')))).toBe('QUJD');
    expect(stripper.flush().length).toBe(0);
  });

  test('a request longer than 4 KiB is removed whole, and holds at most 4 KiB', () => {
    const request = `${ESC}P+q${'41'.repeat(5000)}`;
    expect(strip(`a${request}${ST}b`)).toBe('ab');
    const stripper = new TerminalQueryStripper();
    expect(stripper.push(bytes(request)).length).toBe(0);
    expect(stripper.flush().length).toBeLessThanOrEqual(4096);
  });

  test('flush returns the held bytes of an incomplete sequence, once', () => {
    const stripper = new TerminalQueryStripper();
    expect(text(stripper.push(bytes(`ab${ESC}[?10`)))).toBe('ab');
    expect(text(stripper.flush())).toBe(`${ESC}[?10`);
    expect(text(stripper.flush())).toBe('');
  });

  test('flush returns the head of a request that has not ended, so the live tail completes it', () => {
    for (const head of [`${ESC}[6`, `${ESC}]11;?`, `${ESC}]4;1;?;2`, `${ESC}P$qm`, `${ESC}P+`, `${ESC}]11;?${ESC}`]) {
      const stripper = new TerminalQueryStripper();
      expect([head, text(stripper.push(bytes(head)))]).toEqual([head, '']);
      expect([head, text(stripper.flush())]).toEqual([head, head]);
    }
  });

  test('flush with nothing held returns no bytes', () => {
    const stripper = new TerminalQueryStripper();
    expect(stripper.flush().length).toBe(0);
    stripper.push(bytes(`text${ESC}[6n`));
    expect(stripper.flush().length).toBe(0);
  });

  test('after flush the stripper starts in the ground state', () => {
    const stripper = new TerminalQueryStripper();
    stripper.push(bytes(`${ESC}]0;title`));
    stripper.flush();
    expect(text(stripper.push(bytes(`a${ESC}[6nb`)))).toBe('ab');
  });

  test('an empty push returns no bytes and keeps what is held', () => {
    const stripper = new TerminalQueryStripper();
    stripper.push(bytes(`${ESC}[6`));
    expect(stripper.push(new Uint8Array(0)).length).toBe(0);
    expect(text(stripper.push(bytes('n')))).toBe('');
    expect(text(stripper.flush())).toBe('');
  });

  test('64 KiB of pseudo-random bytes never throw, and pieces give the same bytes as the whole', () => {
    const random = seeded(0x57219);
    const data = new Uint8Array(64 * 1024);
    const hot = bytes(`${ESC}${ESC}${ESC}[[]]?><=;;0123456789ncpqut$+PZ_^X\\\x05\x07\x18\x1a`);
    for (let i = 0; i < data.length; i++) {
      data[i] = random() < 0.6 ? hot[Math.floor(random() * hot.length)]! : Math.floor(random() * 256);
    }
    const whole = new TerminalQueryStripper();
    const wholeOut = text(whole.push(data)) + text(whole.flush());

    const pieces = new TerminalQueryStripper();
    let piecesOut = '';
    for (let at = 0; at < data.length; ) {
      const size = 1 + Math.floor(random() * 97);
      piecesOut += text(pieces.push(data.subarray(at, at + size)));
      at += size;
    }
    piecesOut += text(pieces.flush());

    expect(piecesOut === wholeOut).toBe(true);
    expect(wholeOut.length).toBeLessThan(data.length);
    expect(wholeOut.length).toBeGreaterThan(data.length / 2);
  });

  test('the stripper only removes bytes: the output is a subsequence of the input', () => {
    const random = seeded(7);
    const data = new Uint8Array(16 * 1024);
    const hot = bytes(`${ESC}[]?>=;056ncpqut$+PZ\\\x05\x07`);
    for (let i = 0; i < data.length; i++) {
      data[i] = random() < 0.7 ? hot[Math.floor(random() * hot.length)]! : Math.floor(random() * 256);
    }
    const stripper = new TerminalQueryStripper();
    const head = stripper.push(data);
    const tail = stripper.flush();
    const out = new Uint8Array(head.length + tail.length);
    out.set(head);
    out.set(tail, head.length);
    let at = 0;
    for (const byte of out) {
      while (at < data.length && data[at] !== byte) at++;
      expect(at < data.length).toBe(true);
      at++;
    }
  });
});
