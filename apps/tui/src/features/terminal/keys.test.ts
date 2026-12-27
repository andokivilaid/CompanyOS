import { describe, expect, test } from 'bun:test';

import type { KeyEvent } from '@opentui/core';

import {
  TERMINAL_PANEL_HINT,
  TERMINAL_RESERVED_CHORDS,
  isReservedWhileTerminalFocused,
  matchesTerminalBinding,
} from './keys.ts';

function key(name: string, modifiers: Partial<KeyEvent> = {}): KeyEvent {
  return {
    name,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    sequence: name,
    number: false,
    raw: name,
    eventType: 'press',
    source: 'raw',
    ...modifiers,
  } as KeyEvent;
}

describe('TERMINAL_RESERVED_CHORDS', () => {
  test('is exactly Alt+J, Alt+K, Alt+T, Alt+P, Alt+L and Ctrl+Q', () => {
    expect(TERMINAL_RESERVED_CHORDS).toEqual([
      { key: 'j', alt: true },
      { key: 'k', alt: true },
      { key: 't', alt: true },
      { key: 'p', alt: true },
      { key: 'l', alt: true },
      { key: 'q', ctrl: true },
    ]);
  });

  test('Tab and Shift+Tab are the shell’s: completion, and the mode switch of a coding agent', () => {
    expect(isReservedWhileTerminalFocused(key('tab'))).toBe(false);
    expect(isReservedWhileTerminalFocused(key('tab', { shift: true }))).toBe(false);
  });

  test('Alt+J leaves the panel in a raw terminal (ESC j), under kitty, and as macOS Option+J', () => {
    expect(isReservedWhileTerminalFocused(key('j', { meta: true }))).toBe(true);
    expect(isReservedWhileTerminalFocused(key('j', { option: true, meta: true }))).toBe(true);
    expect(isReservedWhileTerminalFocused(key('∆', { sequence: '∆' }))).toBe(true);
    expect(matchesTerminalBinding(key('j', { meta: true }), 'terminal.leave')).toBe(true);
    expect(isReservedWhileTerminalFocused(key('j'))).toBe(false);
    expect(isReservedWhileTerminalFocused(key('j', { ctrl: true }))).toBe(false);
  });

  test('Alt+K opens the full screen in a raw terminal (ESC k), under kitty, and as macOS Option+K', () => {
    expect(isReservedWhileTerminalFocused(key('k', { meta: true }))).toBe(true);
    expect(isReservedWhileTerminalFocused(key('k', { option: true, meta: true }))).toBe(true);
    expect(isReservedWhileTerminalFocused(key('˚', { sequence: '˚' }))).toBe(true);
    expect(isReservedWhileTerminalFocused(key('k'))).toBe(false);
    expect(isReservedWhileTerminalFocused(key('k', { ctrl: true }))).toBe(false);
  });

  test('the hint row names the way out and the full screen, and fits a 44-column panel', () => {
    expect(TERMINAL_PANEL_HINT).toContain('Alt+J chat');
    expect(TERMINAL_PANEL_HINT).toContain('Alt+K full screen');
    expect(TERMINAL_PANEL_HINT.length).toBeLessThanOrEqual(44);
  });

  test('Alt+L is the app’s in a raw terminal (ESC l) and under kitty', () => {
    expect(isReservedWhileTerminalFocused(key('l', { meta: true }))).toBe(true);
    expect(isReservedWhileTerminalFocused(key('l', { option: true, meta: true }))).toBe(true);
  });

  test('Ctrl+C, Alt+B, the function keys and a plain letter stay the shell’s', () => {
    expect(isReservedWhileTerminalFocused(key('c', { ctrl: true }))).toBe(false);
    expect(isReservedWhileTerminalFocused(key('b', { meta: true }))).toBe(false);
    expect(isReservedWhileTerminalFocused(key('l'))).toBe(false);
    for (let n = 1; n <= 12; n += 1) {
      expect(isReservedWhileTerminalFocused(key(`f${n}`))).toBe(false);
    }
  });
});
