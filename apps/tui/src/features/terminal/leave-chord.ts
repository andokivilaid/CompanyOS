/**
 * `Alt+J` in the raw bytes of the person's terminal.
 *
 * The full-screen terminal passes stdin to the remote shell unchanged, so no
 * key parser sits in between. This is the one key the TUI still reads there:
 * the chord that returns to it (`terminal.leave` in `keys.ts`).
 *
 * A terminal sends `Alt+J` in one of three encodings, by the keyboard mode the
 * program in the shell set:
 *
 *   legacy            `ESC j`
 *   kitty protocol    `CSI 106 ; 3 u`, with optional alternate keys, lock
 *                     modifiers, an event type and a text field
 *   modifyOtherKeys   `CSI 27 ; 3 ; 106 ~`
 *
 * The rule: **one read that is exactly one of these is the chord.** A read is
 * never joined with the next one. `Esc` and then `j` (vim: leave insert mode,
 * move down) are two key presses and arrive as two reads, so they go to the
 * shell. The TUI's own parser joins an `ESC` with a byte that follows within
 * 20 ms. The passthrough does not: to join it would have to hold every `ESC`
 * back, and then the bytes no longer arrive as the person typed them. A
 * terminal writes one key as one write, so the chord arrives as one read.
 */

const ESC = '\x1b';
const CSI = `${ESC}[`;
/** The longest read worth a look: a kitty `Alt+J` with every optional field. */
const MAX_CHORD_BYTES = 40;

const KEY_J = 106;
/** kitty modifier bits. Caps lock and num lock say nothing about the chord. */
const KITTY_ALT = 2;
const KITTY_LOCKS = 64 | 128;
/** kitty event types: press (the default), repeat, release. */
const KITTY_RELEASE = 3;

/** `106[:shifted[:base]] ; modifiers[:event] [; text] u`, after the CSI. */
const KITTY_KEY = /^(\d+)(?::\d*)*;(\d+)(?::(\d+))?(?:;[\d:]*)?u$/;

function isKittyAltJ(body: string): boolean {
  const match = KITTY_KEY.exec(body);
  if (!match) return false;
  if (Number(match[1]) !== KEY_J) return false;
  const modifiers = (Number(match[2]) - 1) & ~KITTY_LOCKS;
  if (modifiers !== KITTY_ALT) return false;
  // The release of the chord is not the chord: the press already left.
  return match[3] === undefined || Number(match[3]) !== KITTY_RELEASE;
}

/** True when this one read of stdin is `Alt+J` and nothing else. */
export function isLeaveChord(bytes: Uint8Array): boolean {
  if (bytes.length < 2 || bytes.length > MAX_CHORD_BYTES) return false;
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  if (text === `${ESC}j`) return true;
  if (text === `${CSI}27;3;${KEY_J}~`) return true;
  return text.startsWith(CSI) && isKittyAltJ(text.slice(CSI.length));
}
