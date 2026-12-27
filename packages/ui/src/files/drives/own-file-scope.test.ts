/**
 * The Your files picker's rules (flag `path_access`, A6.7): paths are relative
 * to the person's own folder, a picked folder covers what is in it, and the
 * Memory folder is in every scope, so it is never a pick.
 */
import { describe, expect, test } from 'bun:test';

import { coveredByPicks, fileScopeKind, isMemoryPath, ownRelativePath, togglePick } from './own-file-scope';

const OWN = '/Users/ada';

describe('fileScopeKind', () => {
  test('null is all, [] is none, a list is a pick', () => {
    expect(fileScopeKind(null)).toBe('all');
    expect(fileScopeKind([])).toBe('none');
    expect(fileScopeKind(['notes'])).toBe('pick');
  });
});

describe('ownRelativePath', () => {
  test('a Files path inside the own folder, with or without its leading slash', () => {
    expect(ownRelativePath(OWN, '/Users/ada/notes')).toBe('notes');
    expect(ownRelativePath(OWN, 'Users/ada/notes/plan.md')).toBe('notes/plan.md');
  });

  test('the folder itself, a neighbour and an escape are not picks', () => {
    expect(ownRelativePath(OWN, '/Users/ada')).toBeNull();
    expect(ownRelativePath(OWN, '/Users/adam/notes')).toBeNull();
    expect(ownRelativePath(OWN, '/Users/ada/../bob/notes')).toBeNull();
    expect(ownRelativePath(OWN, '/Shared/notes')).toBeNull();
  });
});

describe('togglePick', () => {
  test('adds and removes a pick, sorted', () => {
    expect(togglePick(['plan.md'], 'notes')).toEqual(['notes', 'plan.md']);
    expect(togglePick(['notes', 'plan.md'], 'notes')).toEqual(['plan.md']);
  });

  test('picking a folder drops the picks inside it', () => {
    expect(togglePick(['notes/a.md', 'notes/b/c.md', 'notesy.md'], 'notes')).toEqual(['notes', 'notesy.md']);
  });

  test('Memory is never a pick: it is in every scope', () => {
    expect(togglePick(['notes'], 'Memory')).toEqual(['notes']);
    expect(togglePick([], 'Memory/today.md')).toEqual([]);
    expect(isMemoryPath('Memory')).toBe(true);
    expect(isMemoryPath('Memory/today.md')).toBe(true);
    expect(isMemoryPath('Memoryless.md')).toBe(false);
  });
});

describe('coveredByPicks', () => {
  test('a pick and what is inside a picked folder, not a name that only starts the same', () => {
    expect(coveredByPicks(['notes'], 'notes')).toBe(true);
    expect(coveredByPicks(['notes'], 'notes/plan.md')).toBe(true);
    expect(coveredByPicks(['notes'], 'notesy.md')).toBe(false);
    expect(coveredByPicks([], 'notes')).toBe(false);
  });
});
