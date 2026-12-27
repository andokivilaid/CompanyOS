import { describe, expect, test } from 'bun:test';

import { DIFF_ROW_BATCH, MAX_DIFF_ROWS, nextShownRows, parsePatch, parsePatchFile, sliceRowsAcrossFiles } from './parse-patch';

function patchOf(files: number, linesPerFile: number): string {
  let out = '';
  for (let f = 0; f < files; f++) {
    out += `diff --git a/f${f}.ts b/f${f}.ts\nindex 1..2 100644\n--- a/f${f}.ts\n+++ b/f${f}.ts\n@@ -1,0 +1,${linesPerFile} @@\n`;
    for (let i = 0; i < linesPerFile; i++) out += `+line ${i}\n`;
  }
  return out;
}

describe('parsePatch', () => {
  test('parses files, hunks and line numbers', () => {
    const { byPath, truncated } = parsePatch(patchOf(2, 3));
    expect([...byPath.keys()]).toEqual(['f0.ts', 'f1.ts']);
    expect(byPath.get('f0.ts')!.rows).toEqual([
      { kind: 'hunk', num: null, text: '@@ -1,0 +1,3 @@' },
      { kind: 'add', num: 1, text: 'line 0' },
      { kind: 'add', num: 2, text: 'line 1' },
      { kind: 'add', num: 3, text: 'line 2' },
    ]);
    expect(truncated).toBe(false);
  });

  test('caps rows across the whole patch at maxRows and says so', () => {
    const { byPath, truncated } = parsePatch(patchOf(5, 100), 150);
    const total = [...byPath.values()].reduce((n, file) => n + file.rows.length, 0);
    expect(total).toBe(150);
    expect(byPath.size).toBe(2);
    expect(truncated).toBe(true);
  });

  test('the default cap is MAX_DIFF_ROWS', () => {
    const { byPath, truncated } = parsePatch(patchOf(3, 1000));
    const total = [...byPath.values()].reduce((n, file) => n + file.rows.length, 0);
    expect(total).toBe(MAX_DIFF_ROWS);
    expect(truncated).toBe(true);
  });
});

describe('parsePatchFile', () => {
  test('parses only the named file, with no row cap', () => {
    const patch = patchOf(3, 2500);
    const rows = parsePatchFile(patch, 'f1.ts');
    expect(rows?.binary).toBe(false);
    expect(rows?.rows.length).toBe(2501);
    expect(rows?.rows[1]).toEqual({ kind: 'add', num: 1, text: 'line 0' });
  });

  test('a path the patch does not touch → null', () => {
    expect(parsePatchFile(patchOf(1, 3), 'missing.ts')).toBeNull();
  });

  test('a binary file says so', () => {
    const patch = 'diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n';
    expect(parsePatchFile(patch, 'logo.png')).toEqual({ binary: true, rows: [] });
  });
});

describe('progressive diff mount', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'ctx' as const, num: i + 1, text: `l${i}` }));

  test('nextShownRows adds one batch and stops at the total', () => {
    expect(nextShownRows(0, 2000)).toBe(DIFF_ROW_BATCH);
    expect(nextShownRows(1950, 2000)).toBe(2000);
    expect(nextShownRows(2000, 2000)).toBe(2000);
  });

  test('sliceRowsAcrossFiles keeps patch order, cuts one file, leaves out the rest', () => {
    const files = [{ path: 'a', rows: rows(3) }, { path: 'b', rows: rows(5) }, { path: 'c', rows: rows(2) }];
    const shown = sliceRowsAcrossFiles(files, 5);
    expect(shown.map((f) => [f.path, f.rows.length])).toEqual([['a', 3], ['b', 2]]);
    expect(sliceRowsAcrossFiles(files, 10)).toEqual(files);
    expect(sliceRowsAcrossFiles(files, 3).map((f) => f.path)).toEqual(['a']);
  });

  test('files with no rows (binary) pass while the limit lasts', () => {
    const files = [{ path: 'bin', rows: [] }, { path: 'a', rows: rows(2) }];
    expect(sliceRowsAcrossFiles(files, 1).map((f) => [f.path, f.rows.length])).toEqual([['bin', 0], ['a', 1]]);
  });
});
