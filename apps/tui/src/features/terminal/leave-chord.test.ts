import { describe, expect, test } from 'bun:test';

import { TERMINAL_KEYMAP } from './keys.ts';
import { isLeaveChord } from './leave-chord.ts';

const bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const ESC = '\x1b';

describe('isLeaveChord', () => {
  const CHORD: [string, string][] = [
    ['legacy: ESC j in one read', `${ESC}j`],
    ['kitty: CSI 106;3u', `${ESC}[106;3u`],
    ['kitty: an explicit press event', `${ESC}[106;3:1u`],
    ['kitty: a repeat event (the key is held)', `${ESC}[106;3:2u`],
    ['kitty: num lock on', `${ESC}[106;131u`],
    ['kitty: caps lock on', `${ESC}[106;67u`],
    ['kitty: the base-layout key reported', `${ESC}[106::106;3u`],
    ['kitty: an empty text field', `${ESC}[106;3;u`],
    ['modifyOtherKeys: CSI 27;3;106~', `${ESC}[27;3;106~`],
  ];
  for (const [label, read] of CHORD) {
    test(`${label} is the chord`, () => {
      expect(isLeaveChord(bytes(read))).toBe(true);
    });
  }

  const NOT_CHORD: [string, string][] = [
    ['a lone ESC', ESC],
    ['a lone j', 'j'],
    ['an empty read', ''],
    ['ESC j with a byte after it', `${ESC}jx`],
    ['a byte before ESC j', `x${ESC}j`],
    ['ESC j twice', `${ESC}j${ESC}j`],
    ['Alt+Shift+J (ESC J)', `${ESC}J`],
    ['Alt+K', `${ESC}k`],
    ['kitty: plain j', `${ESC}[106u`],
    ['kitty: Ctrl+J', `${ESC}[106;5u`],
    ['kitty: Ctrl+Alt+J', `${ESC}[106;7u`],
    ['kitty: Alt+Shift+J', `${ESC}[106;4u`],
    ['kitty: Alt+K', `${ESC}[107;3u`],
    ['kitty: the release of Alt+J', `${ESC}[106;3:3u`],
    ['kitty: Alt+J and another key in one read', `${ESC}[106;3u${ESC}[107;3u`],
    ['modifyOtherKeys: Ctrl+J', `${ESC}[27;5;106~`],
    ['modifyOtherKeys: Alt+K', `${ESC}[27;3;107~`],
    ['modifyOtherKeys with a byte after it', `${ESC}[27;3;106~x`],
    ['a paste that contains ESC j', `echo ${ESC}j`],
    ['Up', `${ESC}[A`],
  ];
  for (const [label, read] of NOT_CHORD) {
    test(`${label} is not the chord`, () => {
      expect(isLeaveChord(bytes(read))).toBe(false);
    });
  }

  // Decided: a read is never joined with the next one. Esc, then j, is what a
  // person in vim types to leave insert mode and move down.
  test('ESC and j in two reads are two keys for the shell, however close', () => {
    expect(isLeaveChord(bytes(ESC))).toBe(false);
    expect(isLeaveChord(bytes('j'))).toBe(false);
  });

  test('it is the chord the panel leaves with', () => {
    const leave = TERMINAL_KEYMAP.find((binding) => binding.id === 'terminal.leave');
    expect(leave?.chords).toEqual([{ key: 'j', alt: true }]);
    expect('j'.charCodeAt(0)).toBe(106);
  });
});
