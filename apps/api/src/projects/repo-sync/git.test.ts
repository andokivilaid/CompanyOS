import { describe, expect, test } from 'bun:test';
import { mergeLines, parseLandings } from './git';

const text = (value: string) => new TextEncoder().encode(value);

test('each path belongs to the newest commit that names it', () => {
  const commit = (sha: string, at: number, name: string, subject: string, files: string[]) =>
    `\x01${sha.repeat(40)}\x02${at}\x02${name}\x02${name}@x.invalid\x02${subject}\0\n${files.map((f) => `${f}\0`).join('')}`;
  const log = `${commit('a', 200, 'ann', 'edit a', ['a.md', 'b é.md'])}${commit('b', 100, 'bob', 'add a', ['a.md', 'c.md'])}`;
  const landings = parseLandings(log);
  expect([...landings].map(([path, l]) => [path, l.name, l.subject, l.at.getTime()])).toEqual([
    ['a.md', 'ann', 'edit a', 200_000],
    ['b é.md', 'ann', 'edit a', 200_000],
    ['c.md', 'bob', 'add a', 100_000],
  ]);
});

describe('two edits of one file', () => {
  const base = text('one\ntwo\nthree\nfour\n');

  test('merge when they touch different lines', async () => {
    const merged = await mergeLines(base, text('ONE\ntwo\nthree\nfour\n'), text('one\ntwo\nthree\nFOUR\n'));
    expect(new TextDecoder().decode(merged!)).toBe('ONE\ntwo\nthree\nFOUR\n');
  });

  test('do not merge on the same line, or when one is not text', async () => {
    expect(await mergeLines(base, text('1\ntwo\nthree\nfour\n'), text('uno\ntwo\nthree\nfour\n'))).toBeNull();
    expect(await mergeLines(base, new Uint8Array([0, 1, 2]), base)).toBeNull();
    expect(await mergeLines(base, new Uint8Array([0xff, 0xfe]), base)).toBeNull();
  });
});
