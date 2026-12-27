import { describe, expect, test } from 'bun:test';
import { LOCAL_OTHER, planSessionTree, sessionTreeEdits, treePathRefused, type SessionTreeFile, type SessionTreeState } from './workspace-tree';

const f = (path: string, sha: string): SessionTreeFile => [path, '100644', sha, 1];
const state = (files: Record<string, string>, more: Partial<SessionTreeState> = {}) => ({
  files: Object.fromEntries(Object.entries(files).map(([p, s]) => [p, [s, 1, 0] as [string, number, number]])),
  behind: {},
  ...more,
});
const disk = (files: Record<string, string>) => (path: string) => (Object.hasOwn(files, path) ? files[path]! : null);
const changes = (files: SessionTreeFile[], removed: string[] = []) => ({ status: 'changes' as const, files, removed });
const full = (...files: SessionTreeFile[]) => ({ status: 'full' as const, files });
const names = (files: SessionTreeFile[]) => files.map(([p]) => p);

describe('a first layout', () => {
  test('writes what is missing, adopts what is equal, and never writes over a file it did not put there', () => {
    const plan = planSessionTree(null, full(f('a', 'A'), f('b', 'B'), f('c', 'C'), f('d', 'D')), disk({ b: 'B', c: 'mine', d: LOCAL_OTHER }));
    expect(names(plan.write)).toEqual(['a']);
    expect(names(plan.adopt)).toEqual(['b']);
    expect(plan.behind).toEqual({ c: 'C', d: 'D' });
    expect(plan.remove).toEqual([]);
  });
});

describe('a later sync', () => {
  const held = state({ same: '1', moved: '1', mine: '1', both: '1', gone: '1', goneMine: '1', deleted: '1', deletedMoved: '1' });
  const local = disk({ same: '1', moved: '1', mine: 'x', both: 'x', gone: '1', goneMine: 'x' });

  test('changes: an unedited file follows, an edited one stays and is reported behind', () => {
    const plan = planSessionTree(held, changes([f('moved', '2'), f('both', '2'), f('deletedMoved', '2'), f('new', '1')], ['gone', 'goneMine']), local);
    expect(names(plan.write)).toEqual(['moved', 'new']);
    expect(plan.remove).toEqual(['gone']);
    expect(plan.behind).toEqual({ both: '2', deletedMoved: '2', goneMine: null });
  });

  test('a whole tree decides the same, and a file only the box changed is no conflict', () => {
    const plan = planSessionTree(held, full(f('same', '1'), f('moved', '2'), f('mine', '1'), f('both', '2'), f('deleted', '1'), f('deletedMoved', '2')), local);
    expect(names(plan.write)).toEqual(['moved']);
    expect(plan.remove).toEqual(['gone']);
    expect(plan.behind).toEqual({ both: '2', deletedMoved: '2', goneMine: null });
  });

  test('a file gone on both sides is forgotten; a file the tree never held is never removed', () => {
    const plan = planSessionTree(held, changes([], ['deleted', 'unknown']), disk({ unknown: 'mine' }));
    expect(plan.forget).toEqual(['deleted']);
    expect(plan.remove).toEqual([]);
    expect(plan.behind).toEqual({});
  });

  test('behind clears when the box takes the other version, or the workspace goes back', () => {
    const at = state({ a: '1', b: '1' }, { behind: { a: '2', b: '2' } });
    const plan = planSessionTree(at, changes([f('a', '3'), f('b', '1')]), disk({ a: '3', b: 'x' }));
    expect(plan.behind).toEqual({});
    expect(names(plan.adopt)).toEqual(['a']);
  });

  test('behind of a path the answer does not name stays', () => {
    expect(planSessionTree(state({ a: '1' }, { behind: { a: '2' } }), changes([]), disk({ a: 'x' })).behind).toEqual({ a: '2' });
  });
});

test('names that are object members are plain paths', () => {
  const plan = planSessionTree(state({}), changes([f('constructor', '1')], ['toString']), disk({}));
  expect([names(plan.write), plan.forget]).toEqual([['constructor'], []]);
  expect(sessionTreeEdits(state({}), new Map([['constructor', '1']])).added).toEqual(['constructor']);
});

test('edits: added, changed, removed', () => {
  expect(sessionTreeEdits(state({ a: '1', b: '1', c: '1' }), new Map([['a', '1'], ['b', '2'], ['d', '1']]))).toEqual({ added: ['d'], changed: ['b'], removed: ['c'] });
});

test('paths that never reach the disk, and paths that are no tree file', () => {
  for (const path of ['', '/etc/x', '../x', 'a/../b', 'a//b', '.git/config', 'a/.GIT/hooks/x', 'a\\b', 'a\nb', '__proto__']) expect([path, treePathRefused(path)]).toEqual([path, 'unsafe']);
  for (const path of ['memory/a.md', 'memory', '.kortix/tree/state.json', '.kortix/config-state.json', 'apps/x/node_modules/y', 'a.md.mine']) expect([path, treePathRefused(path)]).toEqual([path, 'not_tree']);
  for (const path of ['.kortix/opencode/opencode.json', 'apps/memory/a.ts', '.gitignore', 'memory.md']) expect([path, treePathRefused(path)]).toEqual([path, null]);
});
