import { describe, expect, test } from 'bun:test';
import {
  TERMINAL_ACK_EVERY_BYTES,
  TERMINAL_CLOSE_SUPERSEDED,
  TERMINAL_DEAD_AFTER_MS,
  TERMINAL_FRESH_REPLAY_BYTES,
  TERMINAL_PING_MS,
  TERMINAL_PROTOCOL_VERSION,
  TERMINAL_RESUME_CAPABILITY,
  TERMINAL_RING_BYTES,
  TERMINAL_WINDOW_BYTES,
  TerminalModeTracker,
  buildTerminalConnectQuery,
  cloneTerminalModes,
  equalTerminalModes,
  initialTerminalModes,
  isTerminalModes,
  parseTerminalClientMessage,
  parseTerminalConnectQuery,
  parseTerminalServerMessage,
  quietTerminalModes,
  splitTerminalClientId,
  terminalModeDelta,
  type TerminalModes,
} from '../terminal';

/** One byte per character: `\x1b` and `\xe2` are the bytes 0x1B and 0xE2. */
function bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function text(data: Uint8Array): string {
  let out = '';
  for (const byte of data) out += String.fromCharCode(byte);
  return out;
}

/** A deterministic generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function modesAfter(stream: string, initial?: TerminalModes): TerminalModes {
  const tracker = new TerminalModeTracker(initial);
  tracker.observe(bytes(stream));
  return tracker.modes;
}

function modes(patch: Partial<TerminalModes>): TerminalModes {
  return { ...initialTerminalModes(), ...patch };
}

const ESC = '\x1b';

describe('constants', () => {
  test('the constants hold the values of the wire spec', () => {
    expect(TERMINAL_PROTOCOL_VERSION).toBe(2);
    expect(TERMINAL_RING_BYTES).toBe(4 * 1024 * 1024);
    expect(TERMINAL_FRESH_REPLAY_BYTES).toBe(64 * 1024);
    expect(TERMINAL_WINDOW_BYTES).toBe(1024 * 1024);
    expect(TERMINAL_ACK_EVERY_BYTES).toBe(128 * 1024);
    expect(TERMINAL_PING_MS).toBe(2000);
    expect(TERMINAL_DEAD_AFTER_MS).toBe(6000);
    expect(TERMINAL_CLOSE_SUPERSEDED).toBe(4409);
    expect(TERMINAL_RESUME_CAPABILITY).toBe('terminal.resume');
  });
});

describe('parseTerminalServerMessage', () => {
  const start = {
    t: 'start',
    id: 'kpty_1',
    epoch: 'e-1',
    from: 1234,
    total: 5678,
    reason: 'resume',
    modes: modes({ mouse: [1003], mouseEncoding: [1006], altScreen: 1049, keyboardStack: [1, 5] }),
    cols: 120,
    rows: 40,
  };

  test('a valid start message parses to the same fields', () => {
    expect(parseTerminalServerMessage(JSON.stringify(start))).toEqual(start as never);
  });

  test('every start reason parses', () => {
    for (const reason of ['resume', 'fresh', 'gap', 'new']) {
      expect(parseTerminalServerMessage(JSON.stringify({ ...start, reason }))?.t).toBe('start');
    }
  });

  test('a start with from equal to total parses', () => {
    expect(parseTerminalServerMessage(JSON.stringify({ ...start, from: 5678 }))).not.toBeNull();
  });

  test('an unknown extra field is dropped, not rejected', () => {
    const parsed = parseTerminalServerMessage(JSON.stringify({ ...start, later: true }));
    expect(parsed).toEqual(start as never);
  });

  test('each invalid start field makes the message null', () => {
    const invalid: Array<Record<string, unknown>> = [
      { id: '' },
      { id: 7 },
      { epoch: '' },
      { epoch: null },
      { epoch: 'x'.repeat(129) },
      { from: -1 },
      { from: 1.5 },
      { from: '1234' },
      { from: 5679 },
      { total: -1 },
      { total: null },
      { reason: 'again' },
      { reason: undefined },
      { modes: null },
      { modes: { ...start.modes, mouse: [1003, 1000] } },
      { modes: { ...start.modes, mouse: [1234] } },
      { modes: { ...start.modes, altScreen: 48 } },
      { modes: { ...start.modes, focus: 1 } },
      { modes: { ...start.modes, keyboardStack: new Array(17).fill(1) } },
      { modes: { ...start.modes, modifyOtherKeys: -1 } },
      { cols: 0 },
      { cols: 1001 },
      { cols: 80.5 },
      { rows: 0 },
      { rows: 1001 },
      { rows: '40' },
    ];
    for (const patch of invalid) {
      expect([patch, parseTerminalServerMessage(JSON.stringify({ ...start, ...patch }))]).toEqual([patch, null]);
    }
  });

  test('a start without a modes field is null', () => {
    const { modes: _modes, ...rest } = start;
    expect(parseTerminalServerMessage(JSON.stringify(rest))).toBeNull();
  });

  test('a non-finite number is null', () => {
    // JSON.parse reads 1e999 as Infinity.
    expect(parseTerminalServerMessage('{"t":"pong","n":1e999}')).toBeNull();
    expect(parseTerminalServerMessage(JSON.stringify(start).replace('5678', '1e999'))).toBeNull();
  });

  test('exit parses with a code, and with a signal and no code', () => {
    expect(parseTerminalServerMessage('{"t":"exit","code":0,"signal":null}')).toEqual({
      t: 'exit',
      code: 0,
      signal: null,
    });
    expect(parseTerminalServerMessage('{"t":"exit","code":null,"signal":"SIGKILL"}')).toEqual({
      t: 'exit',
      code: null,
      signal: 'SIGKILL',
    });
  });

  test('each invalid exit field makes the message null', () => {
    expect(parseTerminalServerMessage('{"t":"exit","code":-1,"signal":null}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"exit","code":1.5,"signal":null}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"exit","code":"0","signal":null}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"exit","signal":null}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"exit","code":0,"signal":9}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"exit","code":0}')).toBeNull();
  });

  test('restart parses like exit, and an invalid field makes it null', () => {
    expect(parseTerminalServerMessage('{"t":"restart","code":3,"signal":null}')).toEqual({
      t: 'restart',
      code: 3,
      signal: null,
    });
    expect(parseTerminalServerMessage('{"t":"restart","code":null,"signal":"SIGHUP"}')).toEqual({
      t: 'restart',
      code: null,
      signal: 'SIGHUP',
    });
    expect(parseTerminalServerMessage('{"t":"restart","code":-1,"signal":null}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"restart","code":0}')).toBeNull();
  });

  test('pong parses, and an invalid n is null', () => {
    expect(parseTerminalServerMessage('{"t":"pong","n":7}')).toEqual({ t: 'pong', n: 7 });
    expect(parseTerminalServerMessage('{"t":"pong","n":-7}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"pong","n":"7"}')).toBeNull();
    expect(parseTerminalServerMessage('{"t":"pong"}')).toBeNull();
  });

  test('text that is not a server message is null and never throws', () => {
    const inputs = [
      '',
      'ls -la\r\n',
      '{',
      'null',
      'true',
      '7',
      '"start"',
      '[]',
      '[{"t":"pong","n":1}]',
      '{}',
      '{"t":7}',
      '{"t":"ready"}',
      '{"t":"ping","n":1}',
      '{"t":"resize","cols":80,"rows":24}',
      '{"t":"ack","offset":1}',
      '{"__proto__":{"t":"pong","n":1}}',
    ];
    for (const input of inputs) expect([input, parseTerminalServerMessage(input)]).toEqual([input, null]);
  });
});

describe('parseTerminalClientMessage', () => {
  test('resize, ack and ping parse', () => {
    expect(parseTerminalClientMessage('{"t":"resize","cols":120,"rows":40}')).toEqual({
      t: 'resize',
      cols: 120,
      rows: 40,
    });
    expect(parseTerminalClientMessage('{"t":"ack","offset":5678}')).toEqual({ t: 'ack', offset: 5678 });
    expect(parseTerminalClientMessage('{"t":"ack","offset":0}')).toEqual({ t: 'ack', offset: 0 });
    expect(parseTerminalClientMessage('{"t":"ping","n":7}')).toEqual({ t: 'ping', n: 7 });
  });

  test('resize accepts 1 and 1000 and rejects 0 and 1001', () => {
    expect(parseTerminalClientMessage('{"t":"resize","cols":1,"rows":1000}')).not.toBeNull();
    expect(parseTerminalClientMessage('{"t":"resize","cols":0,"rows":40}')).toBeNull();
    expect(parseTerminalClientMessage('{"t":"resize","cols":1001,"rows":40}')).toBeNull();
    expect(parseTerminalClientMessage('{"t":"resize","cols":120,"rows":0}')).toBeNull();
    expect(parseTerminalClientMessage('{"t":"resize","cols":120,"rows":1001}')).toBeNull();
  });

  test('each invalid field makes the message null', () => {
    const invalid = [
      '{"t":"resize","cols":"120","rows":40}',
      '{"t":"resize","cols":120.5,"rows":40}',
      '{"t":"resize","cols":120}',
      '{"t":"resize","rows":40}',
      '{"t":"resize","cols":-120,"rows":40}',
      '{"t":"resize","cols":1e999,"rows":40}',
      '{"t":"ack"}',
      '{"t":"ack","offset":-1}',
      '{"t":"ack","offset":1.5}',
      '{"t":"ack","offset":"1"}',
      '{"t":"ack","offset":1e999}',
      '{"t":"ack","offset":9007199254740993}',
      '{"t":"ping"}',
      '{"t":"ping","n":-1}',
      '{"t":"ping","n":null}',
    ];
    for (const input of invalid) expect([input, parseTerminalClientMessage(input)]).toEqual([input, null]);
  });

  test('text that is not a client message is null and never throws', () => {
    const inputs = ['', 'exit\r', '{', 'null', '[]', '{}', '{"t":"pong","n":1}', '{"t":"exit","code":0,"signal":null}'];
    for (const input of inputs) expect([input, parseTerminalClientMessage(input)]).toEqual([input, null]);
  });
});

describe('connect query', () => {
  test('a fresh attach builds v, client, cols and rows in that order', () => {
    expect(buildTerminalConnectQuery({ client: 'win_A-1.3', cols: 120, rows: 40 })).toBe(
      'v=2&client=win_A-1.3&cols=120&rows=40',
    );
  });

  test('a resume appends from and epoch', () => {
    expect(buildTerminalConnectQuery({ client: 'w.1', cols: 80, rows: 24, from: 1234, epoch: 'e-1' })).toBe(
      'v=2&client=w.1&cols=80&rows=24&from=1234&epoch=e-1',
    );
  });

  test('from zero is a resume, not a fresh attach', () => {
    expect(buildTerminalConnectQuery({ client: 'w.1', cols: 80, rows: 24, from: 0, epoch: 'e' })).toBe(
      'v=2&client=w.1&cols=80&rows=24&from=0&epoch=e',
    );
  });

  test('from without epoch, or epoch without from, builds a fresh attach', () => {
    expect(buildTerminalConnectQuery({ client: 'w.1', cols: 80, rows: 24, from: 9 })).toBe(
      'v=2&client=w.1&cols=80&rows=24',
    );
    expect(buildTerminalConnectQuery({ client: 'w.1', cols: 80, rows: 24, epoch: 'e' })).toBe(
      'v=2&client=w.1&cols=80&rows=24',
    );
  });

  test('the epoch is percent-encoded', () => {
    const query = buildTerminalConnectQuery({ client: 'w.1', cols: 80, rows: 24, from: 1, epoch: 'a+b/c=&d' });
    expect(query).toBe('v=2&client=w.1&cols=80&rows=24&from=1&epoch=a%2Bb%2Fc%3D%26d');
    expect(parseTerminalConnectQuery(new URLSearchParams(query))?.epoch).toBe('a+b/c=&d');
  });

  test('build then parse returns the same parameters', () => {
    const fresh = { client: 'Zk3_-x.12', cols: 1, rows: 1000 };
    const resume = { client: 'w.999999999', cols: 1000, rows: 1, from: 4194304, epoch: '0f9a' };
    expect(parseTerminalConnectQuery(new URLSearchParams(buildTerminalConnectQuery(fresh)))).toEqual(fresh);
    expect(parseTerminalConnectQuery(new URLSearchParams(buildTerminalConnectQuery(resume)))).toEqual(resume);
  });

  test('a query without v=2 is null', () => {
    expect(parseTerminalConnectQuery(new URLSearchParams('client=w.1&cols=80&rows=24'))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams('v=1&client=w.1&cols=80&rows=24'))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams('v=02&client=w.1&cols=80&rows=24'))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams('v=3&client=w.1&cols=80&rows=24'))).toBeNull();
  });

  test('each invalid client id is null', () => {
    const invalid = ['', 'w', 'w.', '.1', 'w.x', 'w.1.2', 'w w.1', 'w.1234567890', `${'w'.repeat(65)}.1`, 'w.-1', 'w/.1'];
    for (const client of invalid) {
      const search = new URLSearchParams({ v: '2', client, cols: '80', rows: '24' });
      expect([client, parseTerminalConnectQuery(search)]).toEqual([client, null]);
    }
    expect(parseTerminalConnectQuery(new URLSearchParams('v=2&cols=80&rows=24'))).toBeNull();
  });

  test('each invalid size is null', () => {
    for (const size of ['', '0', '1001', '-1', '80.5', 'abc', '8e1', ' 80', '0x50']) {
      const cols = new URLSearchParams({ v: '2', client: 'w.1', cols: size, rows: '24' });
      const rows = new URLSearchParams({ v: '2', client: 'w.1', cols: '80', rows: size });
      expect([size, parseTerminalConnectQuery(cols)]).toEqual([size, null]);
      expect([size, parseTerminalConnectQuery(rows)]).toEqual([size, null]);
    }
    expect(parseTerminalConnectQuery(new URLSearchParams('v=2&client=w.1&rows=24'))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams('v=2&client=w.1&cols=80'))).toBeNull();
  });

  test('from without epoch, epoch without from, and an invalid from or epoch are null', () => {
    const base = 'v=2&client=w.1&cols=80&rows=24';
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=10`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&epoch=e`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=-1&epoch=e`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=1.5&epoch=e`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=abc&epoch=e`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=&epoch=e`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=99999999999999999999&epoch=e`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=10&epoch=`))).toBeNull();
    expect(parseTerminalConnectQuery(new URLSearchParams(`${base}&from=10&epoch=${'e'.repeat(129)}`))).toBeNull();
  });

  test('a fresh attach parses without from and epoch keys', () => {
    const parsed = parseTerminalConnectQuery(new URLSearchParams('v=2&client=w.1&cols=80&rows=24'));
    expect(parsed).toEqual({ client: 'w.1', cols: 80, rows: 24 });
    expect(parsed && 'from' in parsed).toBe(false);
    expect(parsed && 'epoch' in parsed).toBe(false);
  });

  test('splitTerminalClientId returns the window and the connection number', () => {
    expect(splitTerminalClientId('win_A-1.3')).toEqual({ window: 'win_A-1', n: 3 });
    expect(splitTerminalClientId('w.007')).toEqual({ window: 'w', n: 7 });
    expect(splitTerminalClientId('w.999999999')).toEqual({ window: 'w', n: 999999999 });
  });

  test('splitTerminalClientId gives an invalid id the number 0, which supersedes nothing', () => {
    expect(splitTerminalClientId('no-number')).toEqual({ window: 'no-number', n: 0 });
    expect(splitTerminalClientId('w.x')).toEqual({ window: 'w.x', n: 0 });
    expect(splitTerminalClientId('')).toEqual({ window: '', n: 0 });
  });
});

describe('TerminalModes values', () => {
  test('the initial modes are a terminal nothing was written to', () => {
    expect(initialTerminalModes()).toEqual({
      mouse: [],
      mouseEncoding: [],
      focus: false,
      bracketedPaste: false,
      altScreen: 0,
      cursorHidden: false,
      appCursorKeys: false,
      appKeypad: false,
      colorSchemeReports: false,
      keyboardStack: [],
      modifyOtherKeys: 0,
    });
  });

  test('a clone shares no array with its source', () => {
    const source = modes({ mouse: [1000], mouseEncoding: [1006], keyboardStack: [1] });
    const copy = cloneTerminalModes(source);
    expect(copy).toEqual(source);
    copy.mouse.push(1003);
    copy.mouseEncoding.length = 0;
    copy.keyboardStack[0] = 9;
    expect(source).toEqual(modes({ mouse: [1000], mouseEncoding: [1006], keyboardStack: [1] }));
  });

  test('equalTerminalModes compares every field', () => {
    const base = initialTerminalModes();
    expect(equalTerminalModes(base, initialTerminalModes())).toBe(true);
    const patches: Array<Partial<TerminalModes>> = [
      { mouse: [1000] },
      { mouseEncoding: [1006] },
      { focus: true },
      { bracketedPaste: true },
      { altScreen: 1049 },
      { cursorHidden: true },
      { appCursorKeys: true },
      { appKeypad: true },
      { colorSchemeReports: true },
      { keyboardStack: [0] },
      { modifyOtherKeys: 2 },
    ];
    for (const patch of patches) {
      expect([patch, equalTerminalModes(base, modes(patch))]).toEqual([patch, false]);
      expect([patch, equalTerminalModes(modes(patch), modes(patch))]).toEqual([patch, true]);
    }
    expect(equalTerminalModes(modes({ keyboardStack: [1, 2] }), modes({ keyboardStack: [2, 1] }))).toBe(false);
  });

  test('isTerminalModes accepts tracked modes and rejects every malformed field', () => {
    expect(isTerminalModes(initialTerminalModes())).toBe(true);
    expect(
      isTerminalModes(
        modes({
          mouse: [1000, 1001],
          mouseEncoding: [1006],
          focus: true,
          altScreen: 47,
          keyboardStack: new Array(16).fill(31),
          modifyOtherKeys: 2,
        }),
      ),
    ).toBe(true);
    const invalid: unknown[] = [
      null,
      undefined,
      'modes',
      [],
      {},
      { ...initialTerminalModes(), mouse: undefined },
      { ...initialTerminalModes(), mouse: [1003, 1000] },
      { ...initialTerminalModes(), mouse: [1000, 1000] },
      { ...initialTerminalModes(), mouse: [1004] },
      { ...initialTerminalModes(), mouse: ['1000'] },
      { ...initialTerminalModes(), mouse: {} },
      { ...initialTerminalModes(), mouseEncoding: [1000] },
      { ...initialTerminalModes(), mouseEncoding: [1006, 1005] },
      { ...initialTerminalModes(), focus: 0 },
      { ...initialTerminalModes(), bracketedPaste: 'true' },
      { ...initialTerminalModes(), altScreen: 1 },
      { ...initialTerminalModes(), altScreen: '1049' },
      { ...initialTerminalModes(), cursorHidden: null },
      { ...initialTerminalModes(), appCursorKeys: 1 },
      { ...initialTerminalModes(), appKeypad: undefined },
      { ...initialTerminalModes(), colorSchemeReports: 'no' },
      { ...initialTerminalModes(), keyboardStack: [1.5] },
      { ...initialTerminalModes(), keyboardStack: [-1] },
      { ...initialTerminalModes(), keyboardStack: new Array(17).fill(0) },
      { ...initialTerminalModes(), keyboardStack: null },
      { ...initialTerminalModes(), modifyOtherKeys: 1.5 },
      { ...initialTerminalModes(), modifyOtherKeys: -1 },
      { ...initialTerminalModes(), modifyOtherKeys: '2' },
    ];
    for (const value of invalid) expect([value, isTerminalModes(value)]).toEqual([value, false]);
  });

  test('quietTerminalModes turns off the modes that send bytes without a key press and keeps the rest', () => {
    const loud = modes({
      mouse: [1003],
      mouseEncoding: [1006],
      focus: true,
      bracketedPaste: true,
      altScreen: 1049,
      cursorHidden: true,
      appCursorKeys: true,
      appKeypad: true,
      colorSchemeReports: true,
      keyboardStack: [5],
      modifyOtherKeys: 2,
    });
    const quiet = quietTerminalModes(loud);
    expect(quiet).toEqual({ ...loud, mouse: [], focus: false, colorSchemeReports: false });
    quiet.keyboardStack.push(1);
    quiet.mouseEncoding.push(1016);
    expect(loud.keyboardStack).toEqual([5]);
    expect(loud.mouseEncoding).toEqual([1006]);
    expect(loud.mouse).toEqual([1003]);
  });
});

describe('TerminalModeTracker modes', () => {
  test('a new tracker holds the initial modes and is at a boundary', () => {
    const tracker = new TerminalModeTracker();
    expect(tracker.modes).toEqual(initialTerminalModes());
    expect(tracker.atBoundary).toBe(true);
  });

  test('the constructor copies its initial modes and the getter returns a copy', () => {
    const initial = modes({ mouse: [1000], keyboardStack: [1] });
    const tracker = new TerminalModeTracker(initial);
    initial.mouse.push(1001);
    initial.keyboardStack.push(2);
    expect(tracker.modes).toEqual(modes({ mouse: [1000], keyboardStack: [1] }));
    tracker.modes.keyboardStack.push(3);
    expect(tracker.modes).toEqual(modes({ mouse: [1000], keyboardStack: [1] }));
  });

  test('plain text and SGR change no mode', () => {
    expect(modesAfter(`hello\r\n${ESC}[1;31mred${ESC}[0m${ESC}[2J${ESC}[10;20H`)).toEqual(initialTerminalModes());
  });

  test('each mouse mode sets with h and clears with l', () => {
    for (const mode of [9, 1000, 1001, 1002, 1003]) {
      expect(modesAfter(`${ESC}[?${mode}h`).mouse).toEqual([mode]);
      expect(modesAfter(`${ESC}[?${mode}h${ESC}[?${mode}l`).mouse).toEqual([]);
    }
  });

  test('setting a mouse mode replaces the mode that was on', () => {
    expect(modesAfter(`${ESC}[?1000h${ESC}[?1002h`).mouse).toEqual([1002]);
    expect(modesAfter(`${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h`).mouse).toEqual([1003]);
    expect(modesAfter(`${ESC}[?1003h${ESC}[?9h`).mouse).toEqual([9]);
    expect(modesAfter(`${ESC}[?1000h${ESC}[?1001h`).mouse).toEqual([1001]);
  });

  test('resetting any mouse mode turns mouse reporting off', () => {
    expect(modesAfter(`${ESC}[?1003h${ESC}[?1000l`).mouse).toEqual([]);
    expect(modesAfter(`${ESC}[?1000h${ESC}[?1003l`).mouse).toEqual([]);
  });

  test('the usual enable and disable runs of a full-screen program end with mouse off', () => {
    const on = `${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h${ESC}[?1015h${ESC}[?1006h`;
    const off = `${ESC}[?1006l${ESC}[?1015l${ESC}[?1003l${ESC}[?1002l${ESC}[?1000l`;
    expect(modesAfter(on)).toEqual(modes({ mouse: [1003], mouseEncoding: [1006] }));
    expect(modesAfter(on + off)).toEqual(initialTerminalModes());
  });

  test('each mouse encoding sets with h, and a reset clears only the encoding that is on', () => {
    for (const mode of [1005, 1006, 1015, 1016]) {
      expect(modesAfter(`${ESC}[?${mode}h`).mouseEncoding).toEqual([mode]);
      expect(modesAfter(`${ESC}[?${mode}h${ESC}[?${mode}l`).mouseEncoding).toEqual([]);
    }
    expect(modesAfter(`${ESC}[?1006h${ESC}[?1015l`).mouseEncoding).toEqual([1006]);
  });

  test('setting a mouse encoding replaces the encoding that was on', () => {
    expect(modesAfter(`${ESC}[?1005h${ESC}[?1006h`).mouseEncoding).toEqual([1006]);
    expect(modesAfter(`${ESC}[?1006h${ESC}[?1016h`).mouseEncoding).toEqual([1016]);
    expect(modesAfter(`${ESC}[?1016h${ESC}[?1015h`).mouseEncoding).toEqual([1015]);
  });

  test('focus reporting follows ?1004', () => {
    expect(modesAfter(`${ESC}[?1004h`).focus).toBe(true);
    expect(modesAfter(`${ESC}[?1004h${ESC}[?1004l`).focus).toBe(false);
  });

  test('bracketed paste follows ?2004', () => {
    expect(modesAfter(`${ESC}[?2004h`).bracketedPaste).toBe(true);
    expect(modesAfter(`${ESC}[?2004h${ESC}[?2004l`).bracketedPaste).toBe(false);
  });

  test('the alternate screen records the mode that entered it', () => {
    for (const mode of [47, 1047, 1049] as const) {
      expect(modesAfter(`${ESC}[?${mode}h`).altScreen).toBe(mode);
      expect(modesAfter(`${ESC}[?${mode}h${ESC}[?${mode}l`).altScreen).toBe(0);
    }
  });

  test('a second enter keeps the first mode number, and any of the three modes leaves', () => {
    expect(modesAfter(`${ESC}[?1049h${ESC}[?47h`).altScreen).toBe(1049);
    expect(modesAfter(`${ESC}[?1049h${ESC}[?47l`).altScreen).toBe(0);
    expect(modesAfter(`${ESC}[?47h${ESC}[?1049l`).altScreen).toBe(0);
  });

  test('?1048 saves the cursor and is not the alternate screen', () => {
    expect(modesAfter(`${ESC}[?1048h`).altScreen).toBe(0);
  });

  test('the cursor is hidden while ?25 is low', () => {
    expect(modesAfter(`${ESC}[?25l`).cursorHidden).toBe(true);
    expect(modesAfter(`${ESC}[?25l${ESC}[?25h`).cursorHidden).toBe(false);
  });

  test('application cursor keys follow ?1', () => {
    expect(modesAfter(`${ESC}[?1h`).appCursorKeys).toBe(true);
    expect(modesAfter(`${ESC}[?1h${ESC}[?1l`).appCursorKeys).toBe(false);
  });

  test('the application keypad follows ESC = and ESC >', () => {
    expect(modesAfter(`${ESC}=`).appKeypad).toBe(true);
    expect(modesAfter(`${ESC}=${ESC}>`).appKeypad).toBe(false);
  });

  test('color scheme reports follow ?2031', () => {
    expect(modesAfter(`${ESC}[?2031h`).colorSchemeReports).toBe(true);
    expect(modesAfter(`${ESC}[?2031h${ESC}[?2031l`).colorSchemeReports).toBe(false);
  });

  test('one sequence with several parameters applies each of them in order', () => {
    expect(modesAfter(`${ESC}[?1;25;1000;1006;1004;2004;1049;2031h`)).toEqual(
      modes({
        appCursorKeys: true,
        mouse: [1000],
        mouseEncoding: [1006],
        focus: true,
        bracketedPaste: true,
        altScreen: 1049,
        colorSchemeReports: true,
      }),
    );
    expect(modesAfter(`${ESC}[?1000;1002;1003h`).mouse).toEqual([1003]);
    expect(modesAfter(`${ESC}[?1049;25l`)).toEqual(modes({ cursorHidden: true }));
    expect(modesAfter(`${ESC}[?;25;;7l`).cursorHidden).toBe(true);
  });

  test('h and l without the ? marker are ANSI modes and change nothing', () => {
    expect(modesAfter(`${ESC}[1000h${ESC}[25l${ESC}[4h${ESC}[>1000h${ESC}[=25l`)).toEqual(initialTerminalModes());
  });

  test('a mode sequence with an intermediate byte or a sub-parameter is ignored', () => {
    expect(modesAfter(`${ESC}[?1000$h${ESC}[?25 l${ESC}[?1000:1h${ESC}[?10?04h`)).toEqual(initialTerminalModes());
  });

  test('modifyOtherKeys sets with a value and resets without one', () => {
    expect(modesAfter(`${ESC}[>4;2m`).modifyOtherKeys).toBe(2);
    expect(modesAfter(`${ESC}[>4;1m`).modifyOtherKeys).toBe(1);
    expect(modesAfter(`${ESC}[>4;2m${ESC}[>4;0m`).modifyOtherKeys).toBe(0);
    expect(modesAfter(`${ESC}[>4;2m${ESC}[>4m`).modifyOtherKeys).toBe(0);
    expect(modesAfter(`${ESC}[>4;2m${ESC}[>4;m`).modifyOtherKeys).toBe(0);
  });

  test('a key modifier sequence with no parameter resets modifyOtherKeys, and CSI > 4 n disables it', () => {
    expect(modesAfter(`${ESC}[>4;2m${ESC}[>m`).modifyOtherKeys).toBe(0);
    expect(modesAfter(`${ESC}[>4;2m${ESC}[>4n`).modifyOtherKeys).toBe(0);
  });

  test('another key modifier resource and plain SGR leave modifyOtherKeys alone', () => {
    expect(modesAfter(`${ESC}[>4;2m${ESC}[>1;2m${ESC}[>2m${ESC}[4;2m${ESC}[>1n`).modifyOtherKeys).toBe(2);
  });
});

describe('TerminalModeTracker keyboard stack', () => {
  test('CSI > flags u pushes, and without a parameter pushes 0', () => {
    expect(modesAfter(`${ESC}[>1u`).keyboardStack).toEqual([1]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[>u`).keyboardStack).toEqual([1, 5, 0]);
  });

  test('CSI < n u pops n entries, 1 by default', () => {
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[>7u${ESC}[<u`).keyboardStack).toEqual([1, 5]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[>7u${ESC}[<1u`).keyboardStack).toEqual([1, 5]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[>7u${ESC}[<2u`).keyboardStack).toEqual([1]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[>7u${ESC}[<0u`).keyboardStack).toEqual([1, 5]);
  });

  test('a pop of more entries than the stack holds empties it', () => {
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[<9u`).keyboardStack).toEqual([]);
    expect(modesAfter(`${ESC}[<3u`).keyboardStack).toEqual([]);
  });

  test('CSI = flags ; mode u replaces, sets bits or clears bits on the top entry', () => {
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[=8u`).keyboardStack).toEqual([1, 8]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[=8;1u`).keyboardStack).toEqual([1, 8]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[=10;2u`).keyboardStack).toEqual([1, 15]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>15u${ESC}[=5;3u`).keyboardStack).toEqual([1, 10]);
    expect(modesAfter(`${ESC}[>1u${ESC}[>5u${ESC}[=u`).keyboardStack).toEqual([1, 0]);
  });

  test('a set with an unknown mode is ignored', () => {
    expect(modesAfter(`${ESC}[>5u${ESC}[=8;4u`).keyboardStack).toEqual([5]);
  });

  test('a set on an empty stack creates the entry, so the flags are not lost', () => {
    expect(modesAfter(`${ESC}[=5u`).keyboardStack).toEqual([5]);
    expect(modesAfter(`${ESC}[=5;2u`).keyboardStack).toEqual([5]);
    expect(modesAfter(`${ESC}[=5u${ESC}[<u`).keyboardStack).toEqual([]);
  });

  test('the stack is at most 16 deep and a push on a full stack drops the oldest entry', () => {
    let stream = '';
    for (let i = 1; i <= 16; i++) stream += `${ESC}[>${i}u`;
    expect(modesAfter(stream).keyboardStack).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(modesAfter(`${stream}${ESC}[>17u`).keyboardStack).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    expect(modesAfter(`${stream}${ESC}[>17u${ESC}[>18u`).keyboardStack.length).toBe(16);
  });

  test('CSI u and CSI ? u are not stack sequences', () => {
    expect(modesAfter(`${ESC}[>3u${ESC}[u${ESC}[?u${ESC}[5u`).keyboardStack).toEqual([3]);
  });
});

describe('TerminalModeTracker resets', () => {
  const everything = `${ESC}[?1003h${ESC}[?1006h${ESC}[?1004h${ESC}[?2004h${ESC}[?1049h${ESC}[?25l${ESC}[?1h${ESC}=${ESC}[?2031h${ESC}[>5u${ESC}[>4;2m`;

  test('the fixture turns every mode on', () => {
    expect(modesAfter(everything)).toEqual({
      mouse: [1003],
      mouseEncoding: [1006],
      focus: true,
      bracketedPaste: true,
      altScreen: 1049,
      cursorHidden: true,
      appCursorKeys: true,
      appKeypad: true,
      colorSchemeReports: true,
      keyboardStack: [5],
      modifyOtherKeys: 2,
    });
  });

  test('RIS (ESC c) resets every mode and leaves the alternate screen', () => {
    expect(modesAfter(`${everything}${ESC}c`)).toEqual(initialTerminalModes());
  });

  test('DECSTR (CSI ! p) shows the cursor and resets the cursor keys, the keypad and modifyOtherKeys', () => {
    const after = modesAfter(`${everything}${ESC}[!p`);
    expect(after.cursorHidden).toBe(false);
    expect(after.appCursorKeys).toBe(false);
    expect(after.appKeypad).toBe(false);
    expect(after.modifyOtherKeys).toBe(0);
  });

  test('DECSTR keeps the alternate screen, mouse, encoding, focus, paste and keyboard stack', () => {
    expect(modesAfter(`${everything}${ESC}[!p`)).toEqual({
      mouse: [1003],
      mouseEncoding: [1006],
      focus: true,
      bracketedPaste: true,
      altScreen: 1049,
      cursorHidden: false,
      appCursorKeys: false,
      appKeypad: false,
      colorSchemeReports: true,
      keyboardStack: [5],
      modifyOtherKeys: 0,
    });
  });

  test('CSI p without the ! intermediate is not a reset', () => {
    expect(modesAfter(`${ESC}[?25l${ESC}[p${ESC}[?p${ESC}[62;1"p`).cursorHidden).toBe(true);
  });
});

describe('TerminalModeTracker parser', () => {
  // A stream that uses every sequence kind the tracker reads, with text,
  // strings and multi-byte characters between them.
  const representative =
    `caf\xc3\xa9 ${ESC}[?1049h${ESC}[?1000;1006h${ESC}]0;title [?25l\x07` +
    `${ESC}[?25l\xe2\x82\xac${ESC}=${ESC}[>1u${ESC}[>5u${ESC}[=2;2u${ESC}P$qm${ESC}\\` +
    `${ESC}[?2004h${ESC}]8;;http://a/b${ESC}\\${ESC}[>4;2m\xf0\x9f\x98\x80${ESC}[?1004h` +
    `${ESC}_Gapc${ESC}\\${ESC}[<1u${ESC}(B${ESC}[?1h${ESC}[?2031h${ESC}[1;31mdone`;
  const expected = modes({
    mouse: [1000],
    mouseEncoding: [1006],
    focus: true,
    bracketedPaste: true,
    altScreen: 1049,
    cursorHidden: true,
    appCursorKeys: true,
    appKeypad: true,
    colorSchemeReports: true,
    keyboardStack: [1],
    modifyOtherKeys: 2,
  });

  test('the representative stream fed whole gives the expected modes', () => {
    expect(modesAfter(representative)).toEqual(expected);
  });

  test('the representative stream split at every byte position gives the same modes and boundary', () => {
    const data = bytes(representative);
    for (let cut = 0; cut <= data.length; cut++) {
      const tracker = new TerminalModeTracker();
      tracker.observe(data.subarray(0, cut));
      tracker.observe(data.subarray(cut));
      expect([cut, tracker.modes, tracker.atBoundary]).toEqual([cut, expected, true]);
    }
  });

  test('the representative stream fed one byte at a time gives the same modes', () => {
    const data = bytes(representative);
    const tracker = new TerminalModeTracker();
    for (let i = 0; i < data.length; i++) tracker.observe(data.subarray(i, i + 1));
    expect(tracker.modes).toEqual(expected);
    expect(tracker.atBoundary).toBe(true);
  });

  test('an empty chunk changes nothing', () => {
    const tracker = new TerminalModeTracker();
    tracker.observe(bytes(`${ESC}[?10`));
    tracker.observe(new Uint8Array(0));
    tracker.observe(bytes('00h'));
    expect(tracker.modes.mouse).toEqual([1000]);
  });

  test('CAN and SUB abort a CSI sequence', () => {
    expect(modesAfter(`${ESC}[?1000\x18h`).mouse).toEqual([]);
    expect(modesAfter(`${ESC}[?1000\x1ah`).mouse).toEqual([]);
    expect(modesAfter(`${ESC}[?1000\x18h${ESC}[?1004h`).focus).toBe(true);
  });

  test('CAN and SUB abort an escape and a string', () => {
    expect(modesAfter(`${ESC}\x18=`).appKeypad).toBe(false);
    expect(modesAfter(`${ESC}]0;title\x18${ESC}[?1004h`).focus).toBe(true);
    expect(modesAfter(`${ESC}Pdata\x1a${ESC}[?1004h`).focus).toBe(true);
  });

  test('a new ESC inside a CSI restarts the sequence', () => {
    expect(modesAfter(`${ESC}[?1000${ESC}[?1004h`)).toEqual(modes({ focus: true }));
    expect(modesAfter(`${ESC}[?1000${ESC}=`)).toEqual(modes({ appKeypad: true }));
  });

  test('a C0 control inside a CSI does not end it', () => {
    expect(modesAfter(`${ESC}[?10\r\n00h`).mouse).toEqual([1000]);
  });

  test('the payload of an OSC is not parsed, with BEL and with ST', () => {
    expect(modesAfter(`${ESC}]0;[?1000h c =\x07`)).toEqual(initialTerminalModes());
    expect(modesAfter(`${ESC}]0;[?1000h c =${ESC}\\`)).toEqual(initialTerminalModes());
    expect(modesAfter(`${ESC}]0;t\x07${ESC}[?1004h`).focus).toBe(true);
    expect(modesAfter(`${ESC}]0;t${ESC}\\${ESC}[?1004h`).focus).toBe(true);
  });

  test('the payload of DCS, APC, PM and SOS is not parsed, and BEL does not end it', () => {
    for (const opener of ['P', '_', '^', 'X']) {
      const stream = `${ESC}${opener}[?1000h\x07[?1004h c${ESC}\\`;
      expect([opener, modesAfter(stream)]).toEqual([opener, initialTerminalModes()]);
      expect([opener, modesAfter(`${stream}${ESC}[?2004h`).bracketedPaste]).toEqual([opener, true]);
    }
  });

  test('an ESC inside a string that is not ST starts a new sequence', () => {
    expect(modesAfter(`${ESC}]0;title${ESC}[?1004h`).focus).toBe(true);
    expect(modesAfter(`${ESC}Pdata${ESC}=`).appKeypad).toBe(true);
  });

  test('a two-byte escape with an intermediate consumes its final byte', () => {
    // `ESC ( =` designates a character set; the `=` is not the keypad escape.
    expect(modesAfter(`${ESC}(=`).appKeypad).toBe(false);
    expect(modesAfter(`${ESC}#c${ESC}[?25l`)).toEqual(modes({ cursorHidden: true }));
  });

  test('unknown sequences are ignored', () => {
    const stream = `${ESC}[?9999h${ESC}[?0h${ESC}[99999999999999999999h${ESC}[>99u${ESC}[<u${ESC}7${ESC}8${ESC}M${ESC}[~${ESC}[?1000z`;
    expect(modesAfter(stream)).toEqual(modes({ keyboardStack: [] }));
  });

  test('a sequence with more parameters than the tracker keeps is ignored and does not throw', () => {
    const many = new Array(200).fill('25').join(';');
    expect(modesAfter(`${ESC}[?${many}l${ESC}[?1004h`)).toEqual(modes({ focus: true }));
  });

  test('64 KiB of pseudo-random bytes never throw, and pieces give the same modes as the whole', () => {
    const random = seeded(0x7e57ab1e);
    const data = new Uint8Array(64 * 1024);
    // Bias toward the bytes that drive the parser so sequences do complete.
    const hot = bytes(`${ESC}${ESC}${ESC}[[]?><=;0123456789hlucmp!P_^X\\\x07\x18\x1a$`);
    for (let i = 0; i < data.length; i++) {
      data[i] = random() < 0.6 ? hot[Math.floor(random() * hot.length)]! : Math.floor(random() * 256);
    }
    const whole = new TerminalModeTracker();
    expect(() => whole.observe(data)).not.toThrow();

    const pieces = new TerminalModeTracker();
    let changes = 0;
    let last = pieces.modes;
    expect(() => {
      for (let at = 0; at < data.length; ) {
        const size = 1 + Math.floor(random() * 97);
        pieces.observe(data.subarray(at, at + size));
        at += size;
        if (!equalTerminalModes(pieces.modes, last)) changes++;
        last = pieces.modes;
      }
    }).not.toThrow();

    expect(pieces.modes).toEqual(whole.modes);
    expect(pieces.atBoundary).toBe(whole.atBoundary);
    expect(isTerminalModes(whole.modes)).toBe(true);
    // The fixture must exercise the tracker, not pass through as text.
    expect(changes).toBeGreaterThan(20);
  });

  test('uniform random bytes never throw', () => {
    const random = seeded(42);
    const data = new Uint8Array(64 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = Math.floor(random() * 256);
    const tracker = new TerminalModeTracker();
    expect(() => tracker.observe(data)).not.toThrow();
    expect(isTerminalModes(tracker.modes)).toBe(true);
  });
});

describe('TerminalModeTracker atBoundary', () => {
  function boundaryAfter(stream: string): boolean {
    const tracker = new TerminalModeTracker();
    tracker.observe(bytes(stream));
    return tracker.atBoundary;
  }

  test('text and C0 controls are at a boundary', () => {
    expect(boundaryAfter('ls -la\r\n\t\x07')).toBe(true);
  });

  test('a lone ESC and an escape with an intermediate are not at a boundary', () => {
    expect(boundaryAfter(ESC)).toBe(false);
    expect(boundaryAfter(`${ESC}(`)).toBe(false);
    expect(boundaryAfter(`${ESC}(B`)).toBe(true);
    expect(boundaryAfter(`${ESC}=`)).toBe(true);
  });

  test('inside a CSI is not a boundary until its final byte', () => {
    expect(boundaryAfter(`${ESC}[`)).toBe(false);
    expect(boundaryAfter(`${ESC}[?`)).toBe(false);
    expect(boundaryAfter(`${ESC}[?1000`)).toBe(false);
    expect(boundaryAfter(`${ESC}[?1000;`)).toBe(false);
    expect(boundaryAfter(`${ESC}[1 `)).toBe(false);
    expect(boundaryAfter(`${ESC}[?1000h`)).toBe(true);
    expect(boundaryAfter(`${ESC}[?1000\x18`)).toBe(true);
  });

  test('inside an OSC is not a boundary until BEL or ST', () => {
    expect(boundaryAfter(`${ESC}]`)).toBe(false);
    expect(boundaryAfter(`${ESC}]0;title`)).toBe(false);
    expect(boundaryAfter(`${ESC}]0;title${ESC}`)).toBe(false);
    expect(boundaryAfter(`${ESC}]0;title\x07`)).toBe(true);
    expect(boundaryAfter(`${ESC}]0;title${ESC}\\`)).toBe(true);
  });

  test('inside a DCS, APC, PM or SOS string is not a boundary until ST', () => {
    for (const opener of ['P', '_', '^', 'X']) {
      expect([opener, boundaryAfter(`${ESC}${opener}`)]).toEqual([opener, false]);
      expect([opener, boundaryAfter(`${ESC}${opener}data\x07`)]).toEqual([opener, false]);
      expect([opener, boundaryAfter(`${ESC}${opener}data${ESC}`)]).toEqual([opener, false]);
      expect([opener, boundaryAfter(`${ESC}${opener}data${ESC}\\`)]).toEqual([opener, true]);
    }
  });

  test('inside a 2-byte UTF-8 character is not a boundary', () => {
    expect(boundaryAfter('a\xc3')).toBe(false);
    expect(boundaryAfter('a\xc3\xa9')).toBe(true);
  });

  test('inside a 3-byte UTF-8 character is not a boundary', () => {
    expect(boundaryAfter('\xe2')).toBe(false);
    expect(boundaryAfter('\xe2\x82')).toBe(false);
    expect(boundaryAfter('\xe2\x82\xac')).toBe(true);
  });

  test('inside a 4-byte UTF-8 character is not a boundary', () => {
    expect(boundaryAfter('\xf0')).toBe(false);
    expect(boundaryAfter('\xf0\x9f')).toBe(false);
    expect(boundaryAfter('\xf0\x9f\x98')).toBe(false);
    expect(boundaryAfter('\xf0\x9f\x98\x80')).toBe(true);
  });

  test('a character split across observe calls reaches the boundary at its last byte', () => {
    const tracker = new TerminalModeTracker();
    tracker.observe(bytes('\xf0\x9f'));
    expect(tracker.atBoundary).toBe(false);
    tracker.observe(bytes('\x98'));
    expect(tracker.atBoundary).toBe(false);
    tracker.observe(bytes('\x80'));
    expect(tracker.atBoundary).toBe(true);
  });

  test('a broken character does not hold the boundary back', () => {
    // A lead byte followed by ASCII, a stray continuation byte, and bytes that
    // never start a character.
    expect(boundaryAfter('\xe2a')).toBe(true);
    expect(boundaryAfter('\x80')).toBe(true);
    expect(boundaryAfter('\xff\xfe\xc0\xc1\xf5')).toBe(true);
    expect(boundaryAfter('\xe2\xc3')).toBe(false);
    expect(boundaryAfter('\xe2\xc3\xa9')).toBe(true);
  });

  test('an ESC inside a character starts a sequence, and the boundary returns at its end', () => {
    expect(boundaryAfter(`\xe2${ESC}`)).toBe(false);
    expect(boundaryAfter(`\xe2${ESC}[m`)).toBe(true);
  });
});

describe('terminalModeDelta', () => {
  function delta(from: Partial<TerminalModes>, to: Partial<TerminalModes>): string {
    return text(terminalModeDelta(modes(from), modes(to)));
  }

  test('equal modes give no bytes', () => {
    expect(terminalModeDelta(initialTerminalModes(), initialTerminalModes()).length).toBe(0);
    const busy = modes({ mouse: [1003], mouseEncoding: [1006], altScreen: 1049, keyboardStack: [1, 5], focus: true });
    expect(terminalModeDelta(busy, cloneTerminalModes(busy)).length).toBe(0);
  });

  test('leaving the alternate screen uses the mode that entered it', () => {
    expect(delta({ altScreen: 1049 }, {})).toBe(`${ESC}[?1049l`);
    expect(delta({ altScreen: 1047 }, {})).toBe(`${ESC}[?1047l`);
    expect(delta({ altScreen: 47 }, {})).toBe(`${ESC}[?47l`);
  });

  test('entering the alternate screen uses the mode of the target', () => {
    expect(delta({}, { altScreen: 1049 })).toBe(`${ESC}[?1049h`);
    expect(delta({}, { altScreen: 47 })).toBe(`${ESC}[?47h`);
  });

  test('a change of the entering mode leaves with the old number and enters with the new one', () => {
    expect(delta({ altScreen: 47 }, { altScreen: 1049 })).toBe(`${ESC}[?47l${ESC}[?1049h`);
  });

  test('each single mode has one sequence in each direction', () => {
    expect(delta({}, { focus: true })).toBe(`${ESC}[?1004h`);
    expect(delta({ focus: true }, {})).toBe(`${ESC}[?1004l`);
    expect(delta({}, { bracketedPaste: true })).toBe(`${ESC}[?2004h`);
    expect(delta({ bracketedPaste: true }, {})).toBe(`${ESC}[?2004l`);
    expect(delta({}, { cursorHidden: true })).toBe(`${ESC}[?25l`);
    expect(delta({ cursorHidden: true }, {})).toBe(`${ESC}[?25h`);
    expect(delta({}, { appCursorKeys: true })).toBe(`${ESC}[?1h`);
    expect(delta({ appCursorKeys: true }, {})).toBe(`${ESC}[?1l`);
    expect(delta({}, { appKeypad: true })).toBe(`${ESC}=`);
    expect(delta({ appKeypad: true }, {})).toBe(`${ESC}>`);
    expect(delta({}, { colorSchemeReports: true })).toBe(`${ESC}[?2031h`);
    expect(delta({ colorSchemeReports: true }, {})).toBe(`${ESC}[?2031l`);
    expect(delta({}, { modifyOtherKeys: 2 })).toBe(`${ESC}[>4;2m`);
    expect(delta({ modifyOtherKeys: 2 }, {})).toBe(`${ESC}[>4m`);
  });

  test('turning mouse reporting on from off sets the target mode and resets nothing', () => {
    expect(delta({}, { mouse: [1003] })).toBe(`${ESC}[?1003h`);
    expect(delta({}, { mouseEncoding: [1006] })).toBe(`${ESC}[?1006h`);
  });

  test('a change away from a mouse mode resets every mouse mode the target does not hold, then sets the target', () => {
    expect(delta({ mouse: [1003] }, {})).toBe(`${ESC}[?9l${ESC}[?1000l${ESC}[?1001l${ESC}[?1002l${ESC}[?1003l`);
    expect(delta({ mouse: [1000] }, { mouse: [1002] })).toBe(
      `${ESC}[?9l${ESC}[?1000l${ESC}[?1001l${ESC}[?1003l${ESC}[?1002h`,
    );
  });

  test('a change away from a mouse encoding resets every encoding the target does not hold, then sets the target', () => {
    expect(delta({ mouseEncoding: [1006] }, {})).toBe(`${ESC}[?1005l${ESC}[?1006l${ESC}[?1015l${ESC}[?1016l`);
    expect(delta({ mouseEncoding: [1005] }, { mouseEncoding: [1006] })).toBe(
      `${ESC}[?1005l${ESC}[?1015l${ESC}[?1016l${ESC}[?1006h`,
    );
  });

  test('the delta clears a terminal that keeps one flag per mouse mode', () => {
    // Such a terminal holds 1000, 1002 and 1003 after the usual enable run,
    // where the tracker holds 1003. The delta must turn all three off.
    const from = modesAfter(`${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h${ESC}[?1015h${ESC}[?1006h`);
    const flags = new Set([1000, 1002, 1003, 1015, 1006]);
    const out = text(terminalModeDelta(from, initialTerminalModes()));
    for (const match of out.matchAll(/\x1b\[\?(\d+)l/g)) flags.delete(Number(match[1]));
    expect([...flags]).toEqual([]);
  });

  test('the keyboard stack pops every entry of the source and pushes every entry of the target', () => {
    expect(delta({ keyboardStack: [1, 5] }, {})).toBe(`${ESC}[<2u`);
    expect(delta({}, { keyboardStack: [1, 5] })).toBe(`${ESC}[>1u${ESC}[>5u`);
    expect(delta({ keyboardStack: [1, 5] }, { keyboardStack: [1, 7] })).toBe(`${ESC}[<2u${ESC}[>1u${ESC}[>7u`);
    expect(delta({ keyboardStack: [1, 5], focus: true }, { keyboardStack: [1, 5] })).toBe(`${ESC}[?1004l`);
  });

  test('a screen change pops the stack on the old screen and pushes it on the new one', () => {
    expect(delta({ altScreen: 1049, keyboardStack: [5] }, {})).toBe(`${ESC}[<1u${ESC}[?1049l`);
    expect(delta({ keyboardStack: [5] }, { altScreen: 1049, keyboardStack: [5] })).toBe(
      `${ESC}[<1u${ESC}[?1049h${ESC}[>5u`,
    );
  });

  test('the order is: stack pop, screen, reports off, encoding, key modes, reports on, stack push', () => {
    const from = modes({
      mouse: [1000],
      mouseEncoding: [1005],
      focus: true,
      colorSchemeReports: true,
      altScreen: 1049,
      keyboardStack: [1],
      appKeypad: true,
      modifyOtherKeys: 2,
    });
    const to = modes({
      mouse: [1003],
      mouseEncoding: [1006],
      bracketedPaste: true,
      cursorHidden: true,
      appCursorKeys: true,
      keyboardStack: [5],
    });
    expect(text(terminalModeDelta(from, to))).toBe(
      `${ESC}[<1u` +
        `${ESC}[?1049l` +
        `${ESC}[?9l${ESC}[?1000l${ESC}[?1001l${ESC}[?1002l` +
        `${ESC}[?1004l` +
        `${ESC}[?2031l` +
        `${ESC}[?1005l${ESC}[?1015l${ESC}[?1016l${ESC}[?1006h` +
        `${ESC}[?1h` +
        `${ESC}>` +
        `${ESC}[?25l` +
        `${ESC}[?2004h` +
        `${ESC}[>4m` +
        `${ESC}[?1003h` +
        `${ESC}[>5u`,
    );
  });

  test('the delta to the quiet modes turns reporting off and nothing else', () => {
    const loud = modes({ mouse: [1003], mouseEncoding: [1006], focus: true, colorSchemeReports: true, altScreen: 1049 });
    expect(text(terminalModeDelta(loud, quietTerminalModes(loud)))).toBe(
      `${ESC}[?9l${ESC}[?1000l${ESC}[?1001l${ESC}[?1002l${ESC}[?1003l${ESC}[?1004l${ESC}[?2031l`,
    );
  });

  function randomModes(random: () => number): TerminalModes {
    const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    const stack: number[] = [];
    const depth = random() < 0.4 ? 0 : Math.floor(random() * 17);
    for (let i = 0; i < depth; i++) stack.push(Math.floor(random() * 32));
    return {
      mouse: pick([[], [], [9], [1000], [1001], [1002], [1003]]).slice(),
      mouseEncoding: pick([[], [], [1005], [1006], [1015], [1016]]).slice(),
      focus: random() < 0.5,
      bracketedPaste: random() < 0.5,
      altScreen: pick([0, 0, 47, 1047, 1049] as const),
      cursorHidden: random() < 0.5,
      appCursorKeys: random() < 0.5,
      appKeypad: random() < 0.5,
      colorSchemeReports: random() < 0.5,
      keyboardStack: stack,
      modifyOtherKeys: pick([0, 0, 1, 2]),
    };
  }

  test('for 2000 seeded pairs, a tracker at a that observes the delta to b ends at b', () => {
    const random = seeded(0xde17a);
    for (let i = 0; i < 2000; i++) {
      const a = randomModes(random);
      const b = random() < 0.1 ? cloneTerminalModes(a) : randomModes(random);
      const bytesOut = terminalModeDelta(a, b);
      const tracker = new TerminalModeTracker(a);
      tracker.observe(bytesOut);
      if (!equalTerminalModes(tracker.modes, b)) {
        // Print the failing pair.
        expect({ a, b, delta: text(bytesOut), got: tracker.modes }).toEqual({ a, b, delta: text(bytesOut), got: b });
      }
      expect(tracker.atBoundary).toBe(true);
      if (equalTerminalModes(a, b)) expect(bytesOut.length).toBe(0);
    }
  });

  test('for 2000 seeded pairs, the delta holds mode sequences only and touches the screen only on a screen change', () => {
    const random = seeded(0x5c4ee);
    // CSI ? Pm h|l, CSI < n u, CSI > n u, CSI > 4 [; n] m, ESC =, ESC >.
    const sequence = /\x1b(?:\[\?(\d+)([hl])|\[<\d+u|\[>\d+u|\[>4(?:;\d+)?m|=|>)/y;
    for (let i = 0; i < 2000; i++) {
      const a = randomModes(random);
      const b = randomModes(random);
      const out = text(terminalModeDelta(a, b));
      let at = 0;
      while (at < out.length) {
        sequence.lastIndex = at;
        const match = sequence.exec(out);
        expect([out, at, match !== null]).toEqual([out, at, true]);
        if (!match) break;
        if (match[1] === '47' || match[1] === '1047' || match[1] === '1049') {
          expect(a.altScreen).not.toBe(b.altScreen);
        }
        at = sequence.lastIndex;
      }
    }
  });

  test('the delta from any seeded modes to the initial modes restores a tracker to initial', () => {
    const random = seeded(0xe817);
    for (let i = 0; i < 500; i++) {
      const a = randomModes(random);
      const tracker = new TerminalModeTracker(a);
      tracker.observe(terminalModeDelta(a, initialTerminalModes()));
      expect(tracker.modes).toEqual(initialTerminalModes());
    }
  });
});
