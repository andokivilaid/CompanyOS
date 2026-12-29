import { expect, test } from 'bun:test';

import { keyCaps, keyLabel } from './keys';

test('a Mac shows its symbols, ⌘ last of the modifiers', () => {
  expect(keyCaps(['mod', 'shift', 'F'], true)).toEqual(['⇧', '⌘', 'F']);
  expect(keyLabel(['mod', 'alt', 'C'], true)).toBe('⌥⌘C');
});

test('Windows and Linux show words, Ctrl first', () => {
  expect(keyCaps(['mod', 'enter'], false)).toEqual(['Ctrl', 'Enter']);
  expect(keyLabel(['shift', 'mod', 'F'], false)).toBe('Ctrl+Shift+F');
});
