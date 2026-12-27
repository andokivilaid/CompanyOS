/** `fileHistory`: every earlier version of one file of a shared volume, found by asking storage for the file at earlier points. */
import { expect, test } from 'bun:test';
import { fileHistory, type FileAt } from './file-history';

/** A storage that keeps each write of one file: [point, version, size] in order; `floor`: the oldest point it still reads. */
function storage(writes: Array<[number, string | null, number?]>, floor = 0) {
  const asked: number[] = [];
  let atOnce = 0;
  let most = 0;
  const point = (stamp: string) => Number(BigInt(`0x${stamp.slice(0, 16)}`));
  return {
    asked,
    most: () => most,
    head: (n: number) => n.toString(16).padStart(16, '0') + '0000',
    point,
    read: async (stamp: string): Promise<FileAt> => {
      asked.push(point(stamp));
      most = Math.max(most, ++atOnce);
      await Promise.resolve();
      atOnce--;
      if (point(stamp) < floor) return 'gone';
      const w = writes.filter(([p]) => p <= point(stamp)).at(-1);
      return !w || w[1] === null ? null : { version: w[1], size: w[2] ?? 1, mtime: w[0] };
    },
  };
}
const names = (h: { versions: Array<{ version: string | null }> }) => h.versions.map((v) => v.version);

test('names each write, the one a second session replaced a moment later included', async () => {
  const s = storage([[1_000, 'one'], [90_000_000, 'two'], [90_000_001, 'three'], [7_000_000_000, 'four']]);
  const h = await fileHistory(s.read, s.head(9_000_000_000), { limit: 10 });
  expect(names(h)).toEqual(['four', 'three', 'two', 'one']);
  expect(h.complete).toBe(true);
  // Each id reads that version back.
  for (const v of h.versions) expect(await s.read(v.id)).toMatchObject({ version: v.version! });
  expect(s.most()).toBeLessThanOrEqual(8);
});

test('a deleted file has its last version, and an empty file a write passed through is left out', async () => {
  const s = storage([[10, 'old'], [500_000, 'cut', 0], [500_001, 'new'], [900_000, null]]);
  const h = await fileHistory(s.read, s.head(2_000_000), { limit: 10, listed: async () => [s.head(600_000), s.head(20)] });
  expect(names(h)).toEqual([null, 'new', 'old']);
  expect(h.complete).toBe(true);
});

test('stops at what storage no longer keeps, at the limit and at its time', async () => {
  const kept = storage([[100, 'lost'], [3_000, 'edge'], [5_000, 'kept'], [9_000, 'now']], 4_000);
  const h = await fileHistory(kept.read, kept.head(10_000), { limit: 10 });
  expect(names(h)).toEqual(['now', 'kept', 'edge']);
  expect(h.complete).toBe(true);

  const many = storage(Array.from({ length: 50 }, (_, i): [number, string] => [(i + 1) * 1_000, `v${i}`]));
  const cut = await fileHistory(many.read, many.head(60_000), { limit: 5 });
  expect(names(cut)).toEqual(['v49', 'v48', 'v47', 'v46', 'v45']);
  expect(cut.complete).toBe(false);
  // The next page goes on from the last id.
  const next = await fileHistory(many.read, cut.versions.at(-1)!.id, { limit: 2 });
  expect(names(next)).toEqual(['v45', 'v44']);

  const late = await fileHistory(many.read, many.head(60_000), { limit: 50, expired: () => many.asked.length > 100 });
  expect(late.complete).toBe(false);
  expect(late.versions.length).toBeGreaterThan(0);
});

test('a file that never was has no version', async () => {
  const s = storage([]);
  expect(await fileHistory(s.read, s.head(1_000), { limit: 5 })).toEqual({ versions: [], complete: true });
});
