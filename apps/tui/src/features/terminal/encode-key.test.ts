/**
 * The keys OpenTUI 0.5.11 mis-describes to its embedded emulator.
 *
 * Two tables. The first pins the repair rule on plain events. The second runs
 * the real path — host terminal bytes → OpenTUI's key parser → the panel's
 * `encodeTerminalKey` → libghostty's encoder — and pins the bytes the shell
 * receives, because the bytes are the contract.
 */

import { describe, expect, test } from 'bun:test';

import { EmbeddedTerminalRenderable, type KeyEvent } from '@opentui/core';
import { createTestRenderer } from '@opentui/core/testing';

import { encodeTerminalKey, repairTerminalKey } from './encode-key.ts';
import { isReservedWhileTerminalFocused } from './keys.ts';

function key(name: string, fields: Partial<KeyEvent> = {}): KeyEvent {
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
    ...fields,
  } as KeyEvent;
}

describe('repairTerminalKey', () => {
  const REPAIRED: [string, KeyEvent, Partial<KeyEvent>][] = [
    [
      'legacy Alt+B (ESC b) is Alt, not Super',
      key('b', { meta: true, raw: '\x1bb', sequence: '\x1bb' }),
      { name: 'b', option: true, meta: false },
    ],
    [
      'kitty Alt+B (CSI 98;3u) is Alt, not Alt+Super',
      key('b', { meta: true, option: true, source: 'kitty', raw: '\x1b[98;3u' }),
      { name: 'b', option: true, meta: false },
    ],
    [
      'legacy Alt+Backspace (ESC DEL)',
      key('backspace', { meta: true, raw: '\x1b\x7f', sequence: '\x1b\x7f' }),
      { name: 'backspace', option: true, meta: false },
    ],
    [
      'legacy Alt+Ctrl+X keeps Ctrl',
      key('x', { meta: true, ctrl: true, raw: '\x1b\x18', sequence: '\x1b\x18' }),
      { name: 'x', ctrl: true, option: true, meta: false },
    ],
    [
      'legacy Alt+. (ESC .) has no name from the parser',
      key('', { raw: '\x1b.', sequence: '\x1b.' }),
      { name: '.', sequence: '.', option: true, meta: false },
    ],
    ['F1 from SS3 P', key('f1', { code: 'OP', raw: '\x1bOP', sequence: '\x1bOP' }), { code: 'F1' }],
    [
      'F5 from CSI 15~',
      key('f5', { code: '[15~', raw: '\x1b[15~', sequence: '\x1b[15~' }),
      { code: 'F5' },
    ],
    [
      'Shift+F12 from a kitty host',
      key('f12', { shift: true, source: 'kitty', raw: '\x1b[24;2~', sequence: '\x1b[24;2~' }),
      { code: 'F12', shift: true },
    ],
    [
      'Alt+F5 gets both repairs',
      key('f5', { meta: true, option: true, code: '[15~', raw: '\x1b[15;3~' }),
      { code: 'F5', option: true, meta: false },
    ],
  ];

  for (const [label, event, expected] of REPAIRED) {
    test(label, () => {
      expect(repairTerminalKey(event)).toMatchObject(expected);
    });
  }

  const UNTOUCHED: [string, KeyEvent][] = [
    ['a letter', key('a')],
    ['Tab', key('tab', { raw: '\t', sequence: '\t' })],
    ['Shift+Tab', key('tab', { shift: true, raw: '\x1b[Z', sequence: '\x1b[Z' })],
    ['Ctrl+C', key('c', { ctrl: true, raw: '\x03', sequence: '\x03' })],
    ['Up', key('up', { code: '[A', raw: '\x1b[A', sequence: '\x1b[A' })],
    ['Esc', key('escape', { raw: '\x1b', sequence: '\x1b' })],
    // kitty's Meta modifier is its own key; only `option` says Alt there.
    ['kitty Meta+B', key('b', { meta: true, source: 'kitty', raw: '\x1b[98;33u' })],
    ['an unknown escape sequence', key('', { raw: '\x1b[99z', sequence: '\x1b[99z' })],
  ];

  for (const [label, event] of UNTOUCHED) {
    test(`${label} is the emulator's as it is`, () => {
      expect(repairTerminalKey(event)).toBeNull();
    });
  }

  test('never changes the event it was given', () => {
    const event = key('b', { meta: true, raw: '\x1bb' });
    repairTerminalKey(event);
    expect(event.meta).toBe(true);
    expect(event.option).toBe(false);
  });
});

/**
 * One panel on OpenTUI's headless renderer. `press` feeds host-terminal bytes
 * and returns what the PTY receives. The listener is the panel's own key
 * handler, minus the panel bindings: reserved chords are swallowed, a repaired
 * key is encoded here, everything else falls through to the focused emulator.
 */
async function harness(host: 'legacy' | 'kitty') {
  const setup = await createTestRenderer({
    width: 40,
    height: 6,
    kittyKeyboard: host === 'kitty',
    exitOnCtrlC: false,
  });
  const sent: string[] = [];
  const send = (bytes: Uint8Array) => sent.push(Buffer.from(bytes).toString('latin1'));
  const terminal = new EmbeddedTerminalRenderable(setup.renderer, {
    width: 40,
    height: 6,
    onData: (bytes, source) => {
      if (source === 'input') send(bytes);
    },
  });
  setup.renderer.root.add(terminal);
  terminal.focus();
  sent.length = 0;
  setup.renderer.keyInput.on('keypress', (event: KeyEvent) => {
    if (isReservedWhileTerminalFocused(event)) return event.preventDefault();
    const bytes = encodeTerminalKey(event, terminal);
    if (!bytes) return;
    event.preventDefault();
    send(bytes);
  });
  return {
    terminal,
    async press(raw: string): Promise<string> {
      sent.length = 0;
      await setup.mockInput.pressKeys([raw as never]);
      return sent.join('');
    },
    destroy: () => setup.renderer.destroy(),
  };
}

const ESC = '\x1b';

describe('bytes the shell receives', () => {
  const LEGACY_HOST: [string, string, string][] = [
    // label, host bytes, PTY bytes
    ['Tab', '\t', '\t'],
    ['Shift+Tab', `${ESC}[Z`, `${ESC}[Z`],
    ['F1', `${ESC}OP`, `${ESC}OP`],
    ['F2', `${ESC}OQ`, `${ESC}OQ`],
    ['F3', `${ESC}OR`, `${ESC}OR`],
    ['F4', `${ESC}OS`, `${ESC}OS`],
    ['F5', `${ESC}[15~`, `${ESC}[15~`],
    ['F6', `${ESC}[17~`, `${ESC}[17~`],
    ['F7', `${ESC}[18~`, `${ESC}[18~`],
    ['F8', `${ESC}[19~`, `${ESC}[19~`],
    ['F9', `${ESC}[20~`, `${ESC}[20~`],
    ['F10', `${ESC}[21~`, `${ESC}[21~`],
    ['F11', `${ESC}[23~`, `${ESC}[23~`],
    ['F12', `${ESC}[24~`, `${ESC}[24~`],
    ['Shift+F1', `${ESC}[1;2P`, `${ESC}[1;2P`],
    ['Alt+F4', `${ESC}[1;3S`, `${ESC}[1;3S`],
    ['Shift+F5', `${ESC}[15;2~`, `${ESC}[15;2~`],
    ['Ctrl+F12', `${ESC}[24;5~`, `${ESC}[24;5~`],
    ['Alt+B', `${ESC}b`, `${ESC}b`],
    ['Alt+F', `${ESC}f`, `${ESC}f`],
    ['Alt+D', `${ESC}d`, `${ESC}d`],
    ['Alt+.', `${ESC}.`, `${ESC}.`],
    ['Alt+1', `${ESC}1`, `${ESC}1`],
    ['Alt+Backspace', `${ESC}\x7f`, `${ESC}\x7f`],
    ['Alt+Left', `${ESC}[1;3D`, `${ESC}[1;3D`],
    // Unchanged keys, so a repair cannot widen without a red test.
    ['a', 'a', 'a'],
    ['Enter', '\r', '\r'],
    ['Ctrl+C', '\x03', '\x03'],
    ['Backspace', '\x7f', '\x7f'],
    ['Up', `${ESC}[A`, `${ESC}[A`],
    ['Ctrl+Left', `${ESC}[1;5D`, `${ESC}[1;5D`],
  ];

  test('legacy host, shell in legacy mode', async () => {
    const panel = await harness('legacy');
    const got: [string, string][] = [];
    for (const [label, raw] of LEGACY_HOST) got.push([label, await panel.press(raw)]);
    panel.destroy();
    expect(got).toEqual(LEGACY_HOST.map(([label, , bytes]) => [label, bytes]));
  });

  test('the chords the app reserves never reach the shell', async () => {
    const panel = await harness('legacy');
    const got: Record<string, string> = {};
    for (const [label, raw] of [
      ['Alt+T', `${ESC}t`],
      ['Alt+P', `${ESC}p`],
      ['Alt+L', `${ESC}l`],
      ['Alt+J', `${ESC}j`],
      ['Ctrl+Q', '\x11'],
    ] as const) {
      got[label] = await panel.press(raw);
    }
    panel.destroy();
    expect(got).toEqual({ 'Alt+T': '', 'Alt+P': '', 'Alt+L': '', 'Alt+J': '', 'Ctrl+Q': '' });
  });

  test('kitty host: Alt is Alt in both shell modes', async () => {
    const panel = await harness('kitty');
    const legacyShell = await panel.press(`${ESC}[98;3u`);
    // The program in the shell turns the kitty protocol on (disambiguate).
    panel.terminal.write(`${ESC}[>1u`);
    const kittyShell = {
      'Alt+B': await panel.press(`${ESC}[98;3u`),
      'Alt+Backspace': await panel.press(`${ESC}[127;3u`),
      'Shift+Tab': await panel.press(`${ESC}[9;2u`),
      'Shift+F5': await panel.press(`${ESC}[15;2~`),
      F5: await panel.press(`${ESC}[15~`),
    };
    panel.destroy();
    expect(legacyShell).toBe(`${ESC}b`);
    expect(kittyShell).toEqual({
      'Alt+B': `${ESC}[98;3u`,
      'Alt+Backspace': `${ESC}[127;3u`,
      'Shift+Tab': `${ESC}[9;2u`,
      'Shift+F5': `${ESC}[15;2~`,
      F5: `${ESC}[15~`,
    });
  });

  test('legacy host, shell in kitty mode: Alt+B is CSI 98;3u', async () => {
    const panel = await harness('legacy');
    panel.terminal.write(`${ESC}[>1u`);
    const bytes = await panel.press(`${ESC}b`);
    panel.destroy();
    expect(bytes).toBe(`${ESC}[98;3u`);
  });
});
