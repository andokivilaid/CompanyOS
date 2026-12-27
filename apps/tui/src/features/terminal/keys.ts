/**
 * The terminal panel's own bindings (scope `terminal`).
 *
 * The rule that shapes this table: **a focused terminal owns the keyboard.**
 * Every key that is not listed here is encoded and sent to the remote shell,
 * `Ctrl+C`, `Tab` and `Shift+Tab` included — a shell without `Ctrl+C` or
 * completion is not a shell. So a panel binding may not be a bare letter: `y`
 * and `x` belong to the shell (`yes`, `xargs`, vim's yank and cut). Every
 * binding here is therefore an `Alt` chord.
 *
 * Wave 3 folds `TERMINAL_KEYMAP` into `src/keymap.ts`'s single table so the
 * `?` overlay renders it. Until then it matches with the SAME `matchesChord`
 * as every other scope — this file owns rows, never a second matcher.
 */

import type { KeyEvent } from '@opentui/core';

import { type Binding, type Chord, matchesChord } from '../../keymap.ts';

export type TerminalBindingId =
  | 'terminal.leave'
  | 'terminal.copyConnect'
  | 'terminal.close'
  | 'terminal.reconnect'
  | 'terminal.passthrough';

export const TERMINAL_KEYMAP: readonly Binding[] = [
  {
    // `Alt+J` because the default keymaps of bash, zsh, fish, Claude Code,
    // Gemini CLI, OpenCode and pi leave it unbound (checked 2026-12-05). It is
    // two plain bytes (`ESC j`) on a legacy terminal, and Option+J (`∆`) is
    // not a dead key on a Mac.
    id: 'terminal.leave',
    scope: 'terminal',
    chords: [{ key: 'j', alt: true }],
    description: 'Move focus back to the chat input. The panel stays open.',
  },
  {
    id: 'terminal.copyConnect',
    scope: 'terminal',
    chords: [{ key: 'y', alt: true }],
    description: 'Copy `kortix sessions shell <id>` to the clipboard.',
  },
  {
    id: 'terminal.close',
    scope: 'terminal',
    chords: [{ key: 'x', alt: true }],
    description: 'Close the terminal panel.',
  },
  {
    id: 'terminal.reconnect',
    scope: 'terminal',
    chords: [{ key: 'return', alt: true }],
    description: 'Reconnect the terminal now.',
  },
  {
    id: 'terminal.passthrough',
    scope: 'terminal',
    chords: [],
    description:
      'Every other key goes to the remote shell: Ctrl+C, Tab, Shift+Tab, F1–F12 and Alt chords ' +
      'included. Quit the TUI with Ctrl+Q; Alt+K, Alt+T, Alt+P and Alt+L still open the full ' +
      'screen, toggle the panel and open the Ports and Links panels.',
  },
] as const;

/**
 * The six chords the APP keeps while the terminal is focused. The panel
 * swallows them (`preventDefault`) so the shell never sees them:
 *
 *   Alt+J   move focus back to the chat input (`terminal.leave`)
 *   Alt+K   open this terminal full screen (`panel.terminalFull`)
 *   Alt+T   toggle the panel
 *   Alt+P   open the Ports panel
 *   Alt+L   open the Links panel — the URL a CLI just printed is exactly
 *           what a user in the shell wants to open
 *   Ctrl+Q  quit the TUI
 *
 * `Tab` and `Shift+Tab` are deliberately absent: the shell completes with
 * `Tab`, and a coding agent switches modes with `Shift+Tab`. `Alt+J` is the
 * way out instead. `Ctrl+C` is the shell's too, and so is `Alt+B`: readline
 * reads it as backward-word.
 *
 * The panel's own `Alt+Y`, `Alt+X` and `Alt+Enter` are handled before this
 * list is read (`terminal-panel.tsx`).
 */
export const TERMINAL_RESERVED_CHORDS: readonly Chord[] = [
  { key: 'j', alt: true },
  { key: 'k', alt: true },
  { key: 't', alt: true },
  { key: 'p', alt: true },
  { key: 'l', alt: true },
  { key: 'q', ctrl: true },
] as const;

/**
 * The key row above the shell: the way out, the full screen, and close. It
 * fits the narrowest wide panel (44 columns). `Alt+Y` is named beside the
 * command it copies, and `Alt+Enter` by the status line below the shell.
 */
export const TERMINAL_PANEL_HINT = 'Alt+J chat · Alt+K full screen · Alt+X close';

/** True when the app, not the shell, owns this key while the panel is focused. */
export function isReservedWhileTerminalFocused(event: KeyEvent): boolean {
  return TERMINAL_RESERVED_CHORDS.some((chord) => matchesChord(event, chord));
}

/** True when `event` is this terminal binding. */
export function matchesTerminalBinding(event: KeyEvent, id: TerminalBindingId): boolean {
  const binding = TERMINAL_KEYMAP.find((entry) => entry.id === id);
  if (!binding) return false;
  return binding.chords.some((chord) => matchesChord(event, chord));
}
