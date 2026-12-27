import { expect, test } from 'bun:test';
import { firstShown } from './service';

const all = Array.from({ length: 230 }, (_, n) => ({ artifactId: `a${n}`, n }));
function source(rows = all) {
  const reads: number[] = [];
  const read = async (size: number, offset: number) => {
    reads.push(offset);
    return rows.slice(offset, offset + size);
  };
  return { read, reads };
}

test('hidden rows do not shorten the list: it reads on, in order, until the limit is full', async () => {
  const { read, reads } = source();
  const shown = await firstShown(60, read, async (row) => row.n >= 100);
  expect(shown.map((row) => row.n)).toEqual(Array.from({ length: 60 }, (_, i) => 100 + i));
  expect(reads).toEqual([0, 60, 120]);
});

test('one read when every row is visible, and the end of the rows ends the list', async () => {
  const full = source();
  expect(await firstShown(60, full.read, async () => true)).toHaveLength(60);
  expect(full.reads).toEqual([0]);
  const few = source();
  expect(await firstShown(200, few.read, async (row) => row.n % 100 === 0)).toHaveLength(3);
  expect(few.reads).toEqual([0, 200]);
});

test('a row that moves between two reads is listed once, and the reads are bounded', async () => {
  const repeated = [...all.slice(0, 50), all[49]!, ...all.slice(50, 60)];
  const shown = await firstShown(55, async (size, offset) => (offset ? repeated.slice(50) : [...all.slice(0, 50), ...all.slice(45, 50)].slice(0, size)), async () => true);
  expect(new Set(shown.map((row) => row.artifactId)).size).toBe(shown.length);
  expect(shown).toHaveLength(55);
  let reads = 0;
  const endless = async (size: number) => {
    reads++;
    return Array.from({ length: size }, () => ({ artifactId: crypto.randomUUID() }));
  };
  expect(await firstShown(10, endless, async () => false)).toEqual([]);
  expect(reads).toBe(20);
});
