import { describe, expect, test } from 'bun:test';
import { blobOid, decide, ignoredBy, largeDelete, quiet, repositoryPath, type Copy } from './plan';

const a: Copy = { oid: 'a', mode: '100644' };
const b: Copy = { oid: 'b', mode: '100644' };
const c: Copy = { oid: 'c', mode: '100644' };

describe('what happens to one path', () => {
  const on = (base: Copy | null, git: Copy | null, kortix: Copy | null) => decide({ base, git, kortix });

  test('one side changed: its copy goes to the other, a deletion too', () => {
    expect(on(a, b, a)).toEqual({ kind: 'to_kortix' });
    expect(on(a, null, a)).toEqual({ kind: 'to_kortix' });
    expect(on(null, a, null)).toEqual({ kind: 'to_kortix' });
    expect(on(a, a, b)).toEqual({ kind: 'to_git' });
    expect(on(a, a, null)).toEqual({ kind: 'to_git' });
    expect(on(a, a, { ...a, mode: '100755' })).toEqual({ kind: 'to_git' });
  });

  test('equal copies never travel, whatever the last state was', () => {
    for (const base of [null, a, b]) expect(on(base, b, b)).toEqual({ kind: 'same' });
    expect(on(a, null, null)).toEqual({ kind: 'same' });
  });

  test('both sides changed: an edit beats a deletion, two edits are a conflict', () => {
    expect(on(a, null, b)).toEqual({ kind: 'to_git', editKept: true });
    expect(on(a, b, null)).toEqual({ kind: 'to_kortix', editKept: true });
    expect(on(a, b, c)).toEqual({ kind: 'conflict' });
    expect(on(null, b, c)).toEqual({ kind: 'conflict' });
  });

  test('with no state on record, a missing file is new on the other side, never deleted', () => {
    expect(on(null, null, a)).toEqual({ kind: 'to_git' });
    expect(on(null, a, null)).toEqual({ kind: 'to_kortix' });
    expect(on(null, a, b)).toEqual({ kind: 'conflict' });
  });
});

test('a blob id is the one git gives the bytes', () => {
  expect(blobOid(new TextEncoder().encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  expect(blobOid(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
});

test('a /Project file has one repository path, or none', () => {
  expect(repositoryPath('/Project/Memory/notes/a.md')).toBe('memory/notes/a.md');
  expect(repositoryPath('/Project/Apps/site/index.ts')).toBe('apps/site/index.ts');
  expect(repositoryPath('/Project/docs/a.md')).toBe('docs/a.md');
  for (const path of ['/Project/Apps/loose.md', '/Project/memory/a.md', '/Project/apps/site/a.ts', '/Agents/x/a.md', '/Project/Memory']) expect(repositoryPath(path)).toBeNull();
});

describe('a large delete', () => {
  const gone = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}`, oid: `o${i}` }));

  test('waits from 10 files and 30 % of the side', () => {
    expect(largeDelete(gone(9), new Set(), 10)).toBeNull();
    expect(largeDelete(gone(10), new Set(), 34)).toBeNull();
    expect(largeDelete(gone(10), new Set(), 33)?.paths).toHaveLength(10);
  });

  test('a moved file is not a deleted one, and the digest follows the paths', () => {
    expect(largeDelete(gone(12), new Set(gone(12).map((d) => d.oid)), 12)).toBeNull();
    expect(largeDelete(gone(12), new Set(), 12)?.digest).toBe(largeDelete(gone(12).reverse(), new Set(), 12)!.digest);
    expect(largeDelete(gone(12), new Set(), 12)?.digest).not.toBe(largeDelete(gone(13), new Set(), 13)!.digest);
  });
});

test('ignored files follow git: the deepest rule decides, an ignored folder stays closed', () => {
  const ignored = ignoredBy(
    new Map([
      ['.gitignore', '*.log\nbuild/\n/top.txt\nEnv\n'],
      ['apps/site/.gitignore', '!keep.log\n/out\n'],
      ['build/.gitignore', '!kept.md\n'],
    ]),
  );
  for (const path of ['a.log', 'apps/b.log', 'build/kept.md', 'apps/site/build/x', 'top.txt', 'apps/site/out/x.js', 'apps/site/node_modules/p/index.js', '.DS_Store', 'Env']) expect([path, ignored(path)]).toEqual([path, true]);
  for (const path of ['apps/site/keep.log', 'docs/top.txt', 'apps/site/src/out/x.js', 'env', 'builds/a']) expect([path, ignored(path)]).toEqual([path, false]);
});

test('folder changes wait until they are quiet, and at most 10 minutes', () => {
  const at = (s: number) => new Date(1_000_000 + s * 1000);
  const first = quiet({ digest: null, since: null, changedAt: null }, 'x', at(0));
  expect(first.ready).toBe(false);
  expect(quiet(first.next, 'x', at(59)).ready).toBe(false);
  expect(quiet(first.next, 'x', at(60)).ready).toBe(true);
  const moved = quiet(first.next, 'y', at(60));
  expect(moved.ready).toBe(false);
  expect(quiet(moved.next, 'z', at(600)).ready).toBe(true);
  expect(quiet(moved.next, null, at(61))).toEqual({ ready: true, next: { digest: null, since: null, changedAt: null } });
});
