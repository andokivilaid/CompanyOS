import { describe, expect, test } from 'bun:test';

import { collapsesPaste, expandPastes, pasteToken } from './pasted-text.ts';

describe('a long paste is one token (OpenCode rule)', () => {
  test('3 lines or more, or more than 150 characters', () => {
    expect(collapsesPaste('one\ntwo')).toBe(false);
    expect(collapsesPaste('one\ntwo\nthree')).toBe(true);
    expect(collapsesPaste('x'.repeat(150))).toBe(false);
    expect(collapsesPaste('x'.repeat(151))).toBe(true);
    expect(collapsesPaste('\n\none line\n\n')).toBe(false);
  });

  test('the token names the lines and stays unique', () => {
    expect(pasteToken('a\nb\nc', new Set())).toBe('[Pasted ~3 lines]');
    expect(pasteToken('a\nb\nc', new Set(['[Pasted ~3 lines]']))).toBe('[Pasted ~3 lines #2]');
    expect(pasteToken('x'.repeat(200), new Set())).toBe('[Pasted ~1 line]');
  });

  test('the prompt goes out with the full text where a token still is', () => {
    const pastes = new Map([['[Pasted ~3 lines]', 'a\nb\nc']]);
    expect(expandPastes('look: [Pasted ~3 lines] why?', pastes)).toBe('look: a\nb\nc why?');
    expect(expandPastes('token deleted', pastes)).toBe('token deleted');
  });
});
