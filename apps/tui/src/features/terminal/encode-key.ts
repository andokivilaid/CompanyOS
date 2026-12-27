/**
 * Keys OpenTUI 0.5.11 mis-describes to its embedded emulator.
 *
 * The emulator's encoder (libghostty) is right. The adapter in front of it
 * (`@opentui/core` `EmbeddedTerminal.ts`: `modifiers`, `physicalKey`) is not:
 *
 *  1. It reads `KeyEvent.meta` as Super. OpenTUI's key parser sets `meta` for
 *     Alt: alone on a legacy host (`ESC b`), with `option` on a kitty host.
 *     So Alt+B reaches the shell as `b`, or as Alt+Super (`CSI 98;11u`).
 *  2. It has no physical key for F1–F12, so they encode to nothing.
 *  3. The parser gives `ESC` + punctuation (`ESC .`) no name at all.
 *
 * The fix repairs the event and hands it back to the emulator's own encoder.
 * It does not encode bytes here: only the emulator knows the modes the program
 * in the shell set (kitty flags, DECCKM, modifyOtherKeys), and it has no API
 * to read them.
 */

import type { EmbeddedTerminalRenderable, KeyEvent } from '@opentui/core';

const FUNCTION_KEY = /^f([1-9]|1[0-2])$/;
const ESC = '\x1b';

/** The character after `ESC` when `raw` is `ESC` + one non-control character. */
function escPrintable(raw: string): string | null {
  if (!raw.startsWith(ESC)) return null;
  const [char, ...rest] = [...raw.slice(1)];
  if (char === undefined || rest.length > 0 || /\p{Cc}/u.test(char)) return null;
  return char;
}

/**
 * The event the emulator must encode instead of `key`, or null when `key` is
 * already right. Never changes `key`.
 */
export function repairTerminalKey(key: KeyEvent): KeyEvent | null {
  const fields: Partial<KeyEvent> = {};

  // The W3C code (`F5`) is the name libghostty knows the key by.
  const functionKey = FUNCTION_KEY.exec(key.name);
  if (functionKey) fields.code = `F${functionKey[1]}`;

  const unnamed = key.name === '' ? escPrintable(key.raw) : null;
  if (unnamed) {
    Object.assign(fields, { name: unnamed, sequence: unnamed, option: true, meta: false });
  } else if (key.meta && (key.option || key.source !== 'kitty')) {
    // kitty has a Meta modifier of its own: there only `option` says Alt.
    Object.assign(fields, { option: true, meta: false });
  }

  return Object.keys(fields).length > 0 ? ({ ...key, ...fields } as KeyEvent) : null;
}

/**
 * The bytes for a key the adapter gets wrong, or null: the focused emulator
 * takes the event itself. The caller sends the bytes and prevents the default.
 */
export function encodeTerminalKey(
  key: KeyEvent,
  emulator: Pick<EmbeddedTerminalRenderable, 'encodeKey'>,
): Uint8Array | null {
  const repaired = repairTerminalKey(key);
  return repaired ? emulator.encodeKey(repaired) : null;
}
