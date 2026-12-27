import { expect, test } from 'bun:test';
import { compareUtf8, sortUtf8, sortUtf8By } from './utf8-order';

/** The order `compareUtf8` must give: the UTF-8 bytes, as `Buffer.compare` orders them. */
const byBytes = (a: string, b: string) => Math.sign(Buffer.compare(Buffer.from(a), Buffer.from(b)));

/** Park–Miller: every product stays below 2^53, so the sequence is exact. */
function random(seed: number): () => number {
  return () => (seed = (seed * 48_271) % 2_147_483_647);
}
const alphabet = ['a', 'B', '/', '.', 'z', '\u00E9', '\u07FF', '\u0800', '\uD7FF', '\uE000', '\uFF5E', '\uFFFD', '\uFFFF', '\u{10000}', '\u{1F600}', '\u{10FFFF}', '\uD800', '\uDBFF', '\uDC00', '\uDFFF'];

test('code point order: a character past U+FFFF sorts after U+FF5E and U+E000, which UTF-16 code units put after it', () => {
  // U+1F600 is the surrogate pair D83D DE00: by code units it sorts before U+E000 and U+FF5E.
  const astral = 'agents/\u{1F600}.md';
  const fullwidthTilde = 'agents/～.md';
  const privateUse = 'agents/\uE000.md';
  expect(astral < fullwidthTilde && astral < privateUse).toBe(true);
  expect([astral, fullwidthTilde, privateUse].sort(compareUtf8)).toEqual([privateUse, fullwidthTilde, astral]);
  expect(Math.sign(compareUtf8(astral, fullwidthTilde))).toBe(byBytes(astral, fullwidthTilde));
});

test('plain ASCII: byte order, so an upper-case letter sorts before every lower-case one, and a prefix first', () => {
  expect(['b.md', 'a.md', 'B.md', 'agents/a.md', 'agents', 'a'].sort(compareUtf8)).toEqual(['B.md', 'a', 'a.md', 'agents', 'agents/a.md', 'b.md']);
  expect(compareUtf8('agents/a.md', 'agents/a.md')).toBe(0);
});

test('a lone surrogate compares as U+FFFD, as Buffer.from encodes it', () => {
  expect(compareUtf8('\uD800', '�')).toBe(0);
  expect(Math.sign(compareUtf8('x\uD800z', 'x�a'))).toBe(1);
  expect(Math.sign(compareUtf8('x\uDC00', 'x\u{10000}'))).toBe(-1);
  expect(Math.sign(compareUtf8('x\uD83D', 'x😀'))).toBe(-1);
  expect(Math.sign(compareUtf8('x\uD83Dy', 'x😀'))).toBe(-1);
});

test('the sign Buffer.compare gives the UTF-8 bytes, for 20,000 random pairs of ASCII, BMP, astral characters and lone surrogates', () => {
  const next = random(42);
  const word = () => Array.from({ length: next() % 6 }, () => alphabet[next() % alphabet.length]).join('');
  for (let i = 0; i < 20_000; i++) {
    const a = word();
    const b = next() % 4 === 0 ? a + word() : word();
    expect([a, b, Math.sign(compareUtf8(a, b))]).toEqual([a, b, byBytes(a, b)]);
  }
});

test('around the 2,730 code units its 8 KiB buffers take: the same sign, for 2,000 random pairs that share 2,725 to 2,732 three-byte characters', () => {
  const next = random(7);
  const word = () => Array.from({ length: next() % 8 }, () => alphabet[next() % alphabet.length]).join('');
  let over = 0;
  for (let i = 0; i < 2_000; i++) {
    // 中 is 3 bytes of UTF-8: 2,731 of them pass 8,192 bytes, where a buffer would cut the string short.
    const shared = '中'.repeat(2_725 + (next() % 8));
    const a = shared + word();
    const b = shared + word();
    if (a.length > 2_730 || b.length > 2_730) over++;
    expect([a.length, b.length, Math.sign(compareUtf8(a, b))]).toEqual([a.length, b.length, byBytes(a, b)]);
  }
  // Both sides of the limit were compared.
  expect(over).toBeGreaterThan(500);
  expect(over).toBeLessThan(1_900);
});

test('sortUtf8 and sortUtf8By: byte order for lists that UTF-16 order sorts otherwise (a pair, a lone low surrogate, a lone high surrogate)', () => {
  const lists = [
    ['agents/\u{1F600}.md', 'agents/～.md', 'agents/a.md'],
    // A lone low surrogate is U+FFFD, past U+E000; by code units DC00 is before E000.
    ['x\uDC00', 'x\uE000'],
    // A lone high surrogate, the same.
    ['x\uD800', 'x\uE000'],
  ];
  for (const list of lists) {
    const want = list.slice().sort((a, b) => byBytes(a, b));
    expect(list.slice().sort()).not.toEqual(want);
    expect(sortUtf8(list.slice())).toEqual(want);
    expect(sortUtf8By(list.map((path) => ({ path })), (entry) => entry.path).map((entry) => entry.path)).toEqual(want);
  }
});

test('sortUtf8 and sortUtf8By: byte order for a list with no surrogate (ASCII, é, 中, 한, U+FF5E), which is UTF-16 order there', () => {
  const list = ['～.md', '한.md', '中/a.md', 'é.md', 'agents/a.md', 'B.md', 'a.md', 'agents'];
  const want = ['B.md', 'a.md', 'agents', 'agents/a.md', 'é.md', '中/a.md', '한.md', '～.md'];
  expect(list.slice().sort((a, b) => byBytes(a, b))).toEqual(want);
  expect(sortUtf8(list.slice())).toEqual(want);
  expect(sortUtf8By(list.map((path) => ({ path })), (entry) => entry.path).map((entry) => entry.path)).toEqual(want);
});
