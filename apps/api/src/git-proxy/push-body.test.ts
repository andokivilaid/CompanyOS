/**
 * The default bounds of one push body, as numbers, on a fake clock: the
 * command section has 10 s, the pack 60 s from the first pack read, and the
 * upstream 60 s to take the bytes the gate holds. A push holds its command
 * section plus whole blocks, the first one 64 KiB. The command section is
 * parsed once, however the client splits it into chunks. The walk past the
 * push-option section validates each pkt-line length and stops at the
 * section's 1 MiB bound. The gate's answers to each (400, 408, 502, 503) are
 * covered over HTTP by receive-pack-gate.test.ts.
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { PushBody, type PackRead, type ParsedCommands } from './push-body';
import { pushBufferHeld } from './push-buffer-budget';
import * as receivePack from './receive-pack';

const KiB = 1024;
const MAX_PACK = 32 * 1024 * KiB;
const pkt = (s: string) => (Buffer.byteLength(s, 'utf8') + 4).toString(16).padStart(4, '0') + s;
const COMMANDS = Buffer.from(pkt(`${'0'.repeat(40)} ${'a'.repeat(39)}1 refs/heads/feature\0report-status\n`) + '0000', 'latin1');
/** The first 100 bytes of a pack: PACK, version 2, no entry, filler. */
const PACK_START = Buffer.concat([Buffer.from('PACK\0\0\0\x02\0\0\0\0', 'latin1'), Buffer.alloc(88, 7)]);
const FIRST_CHUNK = new Uint8Array(Buffer.concat([COMMANDS, PACK_START]));

let bodies: PushBody[] = [];

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  for (const body of bodies) body.release();
  bodies = [];
  jest.useRealTimers();
});

/** A push whose client sends `chunks`, then ends (`end`) or sends nothing more. */
function push(chunks: Uint8Array[], end: boolean): PushBody {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (end) controller.close();
    },
  });
  const body = new PushBody(stream, 'acc-bounds');
  bodies.push(body);
  return body;
}

/** Whether `work` settled once the callbacks pending now ran; the clock does not move. */
async function settled(work: Promise<unknown>): Promise<boolean> {
  let done = false;
  work.then(
    () => (done = true),
    () => (done = true),
  );
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
  return done;
}

async function commandsOf(body: PushBody): Promise<ParsedCommands> {
  const read = await body.readCommands();
  if (read.status !== 'ok') throw new Error(`commands not read: ${read.status}`);
  return read.parsed;
}

test('the command section has 10 s: at 9,999 ms the read still waits, at 10,000 ms the push is stalled', async () => {
  const read = push([], false).readCommands();
  jest.advanceTimersByTime(9_999);
  expect(await settled(read)).toBe(false);
  jest.advanceTimersByTime(1);
  expect(await read).toEqual({ status: 'stalled' });
});

test('the pack has 60 s from its first read, and the push holds its command section plus one 64 KiB block; at the deadline it is stalled, and on release every byte goes back', async () => {
  const body = push([FIRST_CHUNK], false);
  const read = body.readPack(MAX_PACK, await commandsOf(body));
  expect(await settled(read)).toBe(false);
  expect(pushBufferHeld()).toEqual({ total: COMMANDS.length + 64 * KiB, accounts: 1 });
  jest.advanceTimersByTime(59_999);
  expect(await settled(read)).toBe(false);
  jest.advanceTimersByTime(1);
  expect(await read).toEqual({ kind: 'stalled' });
  body.release();
  expect(pushBufferHeld()).toEqual({ total: 0, accounts: 0 });
});

test('the upstream has 60 s to take the bytes the gate holds: at 60,000 ms the upload is aborted', async () => {
  const body = push([FIRST_CHUNK], true);
  expect((await body.readPack(MAX_PACK, await commandsOf(body))).kind).toBe('read');
  const { signal } = body.forward();
  jest.advanceTimersByTime(59_999);
  expect(signal.aborted).toBe(false);
  jest.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
});

// The client decides how the body is split into chunks. The push hands each
// chunk to one command parser once: every pkt-line header is read once, plus
// once more for each chunk that ends inside a line. A parse of the whole
// section so far on every chunk reads each header once per chunk instead.
test('a command section sent in 64-byte chunks is parsed once: one header read per line and per chunk, and the answer of one chunk', async () => {
  const lines = 600;
  // Capabilities ride on the first command only.
  const line = (index: number) => pkt(`${'0'.repeat(40)} ${'a'.repeat(39)}1 refs/heads/feature-${index}${index === 0 ? '\0report-status' : ''}\n`);
  const section = Buffer.from(Array.from({ length: lines }, (_, index) => line(index)).join('') + '0000', 'latin1');
  const whole = await commandsOf(push([new Uint8Array(section)], true));
  const chunks = Array.from({ length: Math.ceil(section.length / 64) }, (_, index) => new Uint8Array(section.subarray(index * 64, (index + 1) * 64)));
  const headers = spyOn(receivePack, 'pktLineLength');
  try {
    expect(await commandsOf(push(chunks, true))).toEqual(whole);
    expect(whole.updates).toHaveLength(lines);
    // The flush-pkt is one more line. The lower bound proves the spy sees the parser's reads.
    expect(headers.mock.calls.length).toBeGreaterThanOrEqual(lines + 1);
    expect(headers.mock.calls.length).toBeLessThanOrEqual(lines + 1 + chunks.length);
  } finally {
    headers.mockRestore();
  }
});

test('an upstream that took every held byte is never aborted, however long the rest takes', async () => {
  const body = push([FIRST_CHUNK], true);
  expect((await body.readPack(MAX_PACK, await commandsOf(body))).kind).toBe('read');
  const { body: upload, signal } = body.forward();
  const reader = upload.getReader();
  let bytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) bytes += next.value.length;
  expect(bytes).toBe(FIRST_CHUNK.length);
  expect(pushBufferHeld()).toEqual({ total: 0, accounts: 0 });
  jest.advanceTimersByTime(120_000);
  expect(signal.aborted).toBe(false);
});

// A push that asks for `push-options` sends an option section between its
// commands and its pack. The walk past it follows the command section's
// pkt-line rule (receive-pack.ts `pktLineLength`).
describe('the push-option walk validates each pkt-line length', () => {
  const OPTION_COMMANDS = Buffer.from(pkt(`${'0'.repeat(40)} ${'a'.repeat(39)}1 refs/heads/feature\0report-status push-options\n`) + '0000', 'latin1');
  const PACK = PACK_START.toString('latin1');
  const MALFORMED: PackRead = { kind: 'invalid', reason: 'malformed pkt-line length' };
  const TRUNCATED: PackRead = { kind: 'invalid', reason: 'truncated push-option section' };

  /**
   * The pack read of a push whose body holds `commands`, then `rest`, then
   * ends: a pack as its bytes, any other answer as it is. It must answer
   * before the clock moves; then the push is released (which empties the
   * pack's list) and every byte it held goes back.
   */
  async function readAfter(rest: string, commands: Buffer = OPTION_COMMANDS): Promise<PackRead | string> {
    const body = push([new Uint8Array(Buffer.concat([commands, Buffer.from(rest, 'latin1')]))], true);
    const read = body.readPack(MAX_PACK, await commandsOf(body));
    expect(await settled(read)).toBe(true);
    const answer = await read;
    const pack = answer.kind === 'read' && answer.pack ? Buffer.concat(answer.pack.chunks).toString('latin1') : null;
    body.release();
    expect(pushBufferHeld()).toEqual({ total: 0, accounts: 0 });
    return pack ?? answer;
  }

  for (const [rule, headers] of [
    ['a push-option header that is not four hex digits', ['zzzz', '+004', ' 004', '0x08', '04zz', '10g0']],
    ['a push-option length of 1 to 3', ['0001', '0002', '0003']],
    ['a negative push-option length', ['-004', '-001', '-00b']],
    ['an invalid push-option header after a valid one', ['0004-004', `${pkt('ci.skip')}-00b`]],
  ] as const) {
    test(`${rule} ends the walk at once: invalid, and every byte goes back`, async () => {
      for (const header of headers) expect(await readAfter(`${header}0000${PACK}`)).toEqual(MALFORMED);
    });
  }

  test('a body that ends inside the push-option section is invalid', async () => {
    for (const rest of [pkt('ci.skip'), '00ffci.skip', '00']) expect(await readAfter(rest)).toEqual(TRUNCATED);
  });

  test('the push-option section has a size bound: past 1 MiB, flush-pkt included, it is invalid and every byte goes back; one of exactly 1 MiB is read', async () => {
    const BOUND = 1024 * 1024;
    const TOO_LARGE: PackRead = { kind: 'invalid', reason: 'push-option section is implausibly large' };
    /** A section of `size` bytes, its flush-pkt included. */
    const section = (size: number) => '0004'.repeat(size / 4 - 1) + '0000';
    expect(await readAfter(section(BOUND) + PACK)).toBe(PACK);
    expect(await readAfter(section(BOUND + 4) + PACK)).toEqual(TOO_LARGE);
    // A section with no end before the body's: the walk stops at the bound, not at the end of the body.
    expect(await readAfter('0004'.repeat((2 * BOUND) / 4))).toEqual(TOO_LARGE);
  });

  test('a valid push-option section: the pack after it is read, from its signature on', async () => {
    expect(await readAfter(`${pkt('ci.skip')}${pkt('merge_request.create')}0000${PACK}`)).toBe(PACK);
    // An empty section, and an empty option line, are whole pkt-lines.
    expect(await readAfter(`0000${PACK}`)).toBe(PACK);
    expect(await readAfter(`00040000${PACK}`)).toBe(PACK);
  });

  test('a push with push options and no pack (a delete) reads no pack', async () => {
    expect(await readAfter(`${pkt('ci.skip')}0000`)).toEqual({ kind: 'read', pack: null });
  });

  test('bytes after the option section that are not a pack are no pack', async () => {
    expect(await readAfter('0000junk')).toEqual({ kind: 'read', pack: null });
  });

  test('without the push-options capability, the bytes after the commands are not read as options', async () => {
    expect(await readAfter(PACK, COMMANDS)).toBe(PACK);
    expect(await readAfter(`-004${PACK}`, COMMANDS)).toEqual({ kind: 'read', pack: null });
  });
});
