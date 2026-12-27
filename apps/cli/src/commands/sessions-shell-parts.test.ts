import { describe, expect, test } from 'bun:test';

import {
  COMPUTER_HINT_LINE,
  TitleLine,
  commandScript,
  computerHint,
  createLeaveKeys,
  exitCodeForEnd,
  isInterruptKey,
  olderDaemonLine,
  parseShellArgv,
  probeAnswer,
  shellQuote,
  titleText,
} from './sessions-shell-parts.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('parseShellArgv', () => {
  test('a bare attach, with and without a session id', () => {
    expect(parseShellArgv([])).toEqual({ kind: 'attach', sessionArg: undefined, wantNew: false, opts: {} });
    expect(parseShellArgv(['sess-1', '--new'])).toEqual({
      kind: 'attach',
      sessionArg: 'sess-1',
      wantNew: true,
      opts: {},
    });
  });

  test('takes --workspace, --project and --host in both forms', () => {
    expect(parseShellArgv(['sess-1', '--workspace', 'ws-1', '--host=cloud'])).toEqual({
      kind: 'attach',
      sessionArg: 'sess-1',
      wantNew: false,
      opts: { projectArg: 'ws-1', hostArg: 'cloud' },
    });
    expect(parseShellArgv(['--project=ws-2', 'sess-1'])).toMatchObject({ opts: { projectArg: 'ws-2' } });
  });

  test('ls and kill, with and without a session id', () => {
    expect(parseShellArgv(['ls', '--json'])).toEqual({
      kind: 'pty',
      sub: 'ls',
      sessionArg: undefined,
      ptyId: undefined,
      json: true,
      opts: {},
    });
    expect(parseShellArgv(['sess-1', 'kill', 'kpty_1'])).toEqual({
      kind: 'pty',
      sub: 'kill',
      sessionArg: 'sess-1',
      ptyId: 'kpty_1',
      json: false,
      opts: {},
    });
  });

  test('everything after -- is the command, never an option of the CLI', () => {
    expect(parseShellArgv(['sess-1', '--', 'ls', '-la', '--new', '--json'])).toEqual({
      kind: 'exec',
      sessionArg: 'sess-1',
      command: ['ls', '-la', '--new', '--json'],
      opts: {},
    });
    expect(parseShellArgv(['sess-1', '--host', 'cloud', '--', 'kill', '1'])).toEqual({
      kind: 'exec',
      sessionArg: 'sess-1',
      command: ['kill', '1'],
      opts: { hostArg: 'cloud' },
    });
    expect(parseShellArgv(['--', 'make', 'test'])).toMatchObject({ kind: 'exec', sessionArg: undefined });
  });

  test('a second -- belongs to the command', () => {
    expect(parseShellArgv(['sess-1', '--', 'git', 'log', '--', 'src'])).toMatchObject({
      command: ['git', 'log', '--', 'src'],
    });
  });

  test('rejects an empty command, two session ids, an unknown option and a flag without a value', () => {
    expect(parseShellArgv(['sess-1', '--'])).toEqual({ kind: 'error', message: 'Pass a command after `--`.' });
    expect(parseShellArgv(['a', 'b'])).toEqual({ kind: 'error', message: 'Pass at most one session id.' });
    expect(parseShellArgv(['a', 'b', '--', 'ls'])).toEqual({ kind: 'error', message: 'Pass at most one session id.' });
    expect(parseShellArgv(['sess-1', '--nwe'])).toEqual({ kind: 'error', message: 'unknown option "--nwe"' });
    expect(parseShellArgv(['sess-1', '--host'])).toEqual({ kind: 'error', message: '--host requires a value' });
    expect(parseShellArgv(['sess-1', 'ls', '--', 'ls'])).toEqual({
      kind: 'error',
      message: '`ls` takes no command. Run it as `kortix sessions shell <session-id> -- ls`.',
    });
  });
});

describe('the command line of a command terminal', () => {
  test('shellQuote keeps plain words and quotes the rest', () => {
    expect(shellQuote('ls')).toBe('ls');
    expect(shellQuote('src/a-b_c.ts')).toBe('src/a-b_c.ts');
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('my dir')).toBe("'my dir'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote('$HOME;rm -rf *')).toBe("'$HOME;rm -rf *'");
  });

  test('commandScript is the quoted command and nothing else', () => {
    expect(commandScript(['echo', 'a b', '&&', 'ls'])).toBe("echo 'a b' '&&' ls");
    expect(commandScript(['cat'])).toBe('cat');
  });

  test('olderDaemonLine names the way out', () => {
    expect(olderDaemonLine('sess-1')).toBe(
      "This session's sandbox runs an older daemon that cannot run a command this way. " +
        'Restart the session, or use an interactive shell: kortix sessions shell sess-1',
    );
  });
});

describe('exitCodeForEnd', () => {
  test('the code of the remote shell', () => {
    expect(exitCodeForEnd({ kind: 'exit', code: 0, signal: null })).toBe(0);
    expect(exitCodeForEnd({ kind: 'exit', code: 3, signal: null })).toBe(3);
  });

  test('a signal is 128 plus its number, and 1 when the signal is not known', () => {
    expect(exitCodeForEnd({ kind: 'exit', code: null, signal: 'SIGKILL' })).toBe(137);
    expect(exitCodeForEnd({ kind: 'exit', code: null, signal: 'SIGTERM' })).toBe(143);
    expect(exitCodeForEnd({ kind: 'exit', code: null, signal: 'SIGHUP' })).toBe(129);
    expect(exitCodeForEnd({ kind: 'exit', code: null, signal: 'SIGWHAT' })).toBe(1);
    expect(exitCodeForEnd({ kind: 'exit', code: null, signal: null })).toBe(1);
  });

  test('detached is 0 and failed is 1', () => {
    expect(exitCodeForEnd({ kind: 'detached' })).toBe(0);
    expect(exitCodeForEnd({ kind: 'failed', message: 'no' })).toBe(1);
  });
});

describe('titleText', () => {
  test('one text per state that is not live', () => {
    expect(titleText('api', { state: 'reconnecting', attempt: 2, downMs: 1500 })).toBe('api · reconnecting…');
    expect(titleText('api', { state: 'asleep' })).toBe('api · asleep, press a key to wake it');
    expect(titleText('api', { state: 'waking' })).toBe('api · waking…');
    expect(titleText('api', { state: 'unresponsive' })).toBe('api · not answering (Ctrl-C twice to leave)');
    expect(titleText('api', { state: 'live' })).toBeNull();
    expect(titleText('api', { state: 'connecting' })).toBeNull();
  });
});

describe('TitleLine', () => {
  function harness() {
    const out: string[] = [];
    const title = new TitleLine({ session: 'api', write: (text) => out.push(text) });
    return { title, out };
  }

  test('writes nothing while live', () => {
    const h = harness();
    h.title.status({ state: 'live' });
    expect(h.out).toEqual([]);
    expect(h.title.restore()).toBe('');
  });

  test('reconnecting shows from the status that says 1 s down, through the title stack', () => {
    const h = harness();
    h.title.status({ state: 'reconnecting', attempt: 1, downMs: 0 });
    h.title.status({ state: 'reconnecting', attempt: 2, downMs: 300 });
    h.title.status({ state: 'reconnecting', attempt: 3, downMs: 999 });
    expect(h.out).toEqual([]);
    h.title.status({ state: 'reconnecting', attempt: 3, downMs: 1000 });
    h.title.status({ state: 'reconnecting', attempt: 4, downMs: 1800 });
    expect(h.out).toEqual(['\x1b[22;0t\x1b]2;api · reconnecting…\x07']);
  });

  test('a reconnect that ends within 1 s never touches the title, and no timer shows one later', () => {
    const h = harness();
    h.title.status({ state: 'reconnecting', attempt: 1, downMs: 0 });
    h.title.status({ state: 'live' });
    expect(h.out).toEqual([]);
    expect(h.title.restore()).toBe('');
  });

  test('asleep, waking and unresponsive show at once; live restores the title', () => {
    const h = harness();
    h.title.status({ state: 'asleep' });
    h.title.status({ state: 'waking' });
    h.title.status({ state: 'live' });
    h.title.status({ state: 'unresponsive' });
    expect(h.out).toEqual([
      '\x1b[22;0t\x1b]2;api · asleep, press a key to wake it\x07',
      '\x1b]2;api · waking…\x07',
      '\x1b[23;0t',
      '\x1b[22;0t\x1b]2;api · not answering (Ctrl-C twice to leave)\x07',
    ]);
  });

  test('a title that is shown stays through a short reconnecting status', () => {
    const h = harness();
    h.title.status({ state: 'asleep' });
    h.title.status({ state: 'reconnecting', attempt: 1, downMs: 400 });
    expect(h.out).toHaveLength(1);
    expect(h.title.restore()).toBe('\x1b[23;0t');
  });

  test('restore pops the title once', () => {
    const h = harness();
    h.title.status({ state: 'asleep' });
    expect(h.title.restore()).toBe('\x1b[23;0t');
    expect(h.title.restore()).toBe('');
  });

  test('control characters of a session name never reach the terminal', () => {
    expect(titleText('a\x07b\x1b]2;c', { state: 'waking' })).toBe('ab]2;c · waking…');
  });
});

describe('leaving a session that is not live', () => {
  test('isInterruptKey reads Ctrl-C in every encoding a terminal sends', () => {
    expect(isInterruptKey(bytes('\x03'))).toBe(1);
    expect(isInterruptKey(bytes('\x03\x03'))).toBe(2);
    expect(isInterruptKey(bytes('\x1b[99;5u'))).toBe(1);
    expect(isInterruptKey(bytes('\x1b[27;5;99~'))).toBe(1);
    expect(isInterruptKey(bytes('c'))).toBe(0);
    expect(isInterruptKey(bytes('\x03x'))).toBe(0);
    expect(isInterruptKey(bytes(''))).toBe(0);
  });

  test('two Ctrl-C within 2 s leave', () => {
    let now = 0;
    const keys = createLeaveKeys(() => now);
    expect(keys.press(bytes('\x03'), false)).toBe(false);
    now = 2000;
    expect(keys.press(bytes('\x03'), false)).toBe(true);
  });

  test('two Ctrl-C more than 2 s apart do not leave, and the second starts a new pair', () => {
    let now = 0;
    const keys = createLeaveKeys(() => now);
    expect(keys.press(bytes('\x03'), false)).toBe(false);
    now = 2001;
    expect(keys.press(bytes('\x03'), false)).toBe(false);
    now = 3000;
    expect(keys.press(bytes('\x03'), false)).toBe(true);
  });

  test('another key between them starts over', () => {
    const keys = createLeaveKeys(() => 0);
    expect(keys.press(bytes('\x03'), false)).toBe(false);
    expect(keys.press(bytes('a'), false)).toBe(false);
    expect(keys.press(bytes('\x03'), false)).toBe(false);
  });

  test('while live Ctrl-C never leaves, and a press from before does not count later', () => {
    const keys = createLeaveKeys(() => 0);
    expect(keys.press(bytes('\x03'), true)).toBe(false);
    expect(keys.press(bytes('\x03'), true)).toBe(false);
    expect(keys.press(bytes('\x03\x03'), true)).toBe(false);
    expect(keys.press(bytes('\x03'), false)).toBe(false);
  });

  test('two Ctrl-C in one read leave', () => {
    const keys = createLeaveKeys(() => 0);
    expect(keys.press(bytes('\x03\x03'), false)).toBe(true);
  });
});

describe('probeAnswer', () => {
  const error = (status: number) => Object.assign(new Error('refused'), { status });

  test('maps the session status to the state of its sandbox', async () => {
    expect(await probeAnswer(async () => ({ status: 'running' }))).toBe('running');
    expect(await probeAnswer(async () => ({ status: 'provisioning' }))).toBe('running');
    expect(await probeAnswer(async () => ({ status: 'stopped' }))).toBe('stopped');
    expect(await probeAnswer(async () => ({ status: 'completed' }))).toBe('stopped');
    expect(await probeAnswer(async () => ({ status: 'failed' }))).toBe('stopped');
  });

  test('a refused or missing session is gone', async () => {
    for (const status of [401, 403, 404, 410]) {
      expect(
        await probeAnswer(async () => {
          throw error(status);
        }),
      ).toBe('gone');
    }
  });

  test('any other failure is not an answer', async () => {
    await expect(
      probeAnswer(async () => {
        throw error(503);
      }),
    ).rejects.toThrow('refused');
    await expect(
      probeAnswer(async () => {
        throw new Error('network');
      }),
    ).rejects.toThrow('network');
  });
});

describe('the connect-this-computer line', () => {
  const NOW = Date.parse('2026-12-05T12:00:00.000Z');
  const HOUR = 3_600_000;
  const base = {
    interactive: true,
    inSession: false,
    here: 'not_connected' as const,
    origin: 'https://api.example.test',
    stamps: {},
    now: NOW,
  };

  test('an interactive attach from a computer that is not connected shows it once', () => {
    expect(computerHint(base)).toEqual({ show: true, stamps: { 'https://api.example.test': '2026-12-05T12:00:00.000Z' } });
    expect(COMPUTER_HINT_LINE).toBe(
      'Connect this computer so the session can open its files and clipboard: kortix computer connect',
    );
  });

  test('at most once a day per host', () => {
    const shown = { 'https://api.example.test': new Date(NOW - 23 * HOUR).toISOString() };
    expect(computerHint({ ...base, stamps: shown }).show).toBe(false);
    const dayOld = { 'https://api.example.test': new Date(NOW - 24 * HOUR).toISOString() };
    expect(computerHint({ ...base, stamps: dayOld }).show).toBe(true);
    // Another host has its own day.
    expect(computerHint({ ...base, stamps: shown, origin: 'https://dev-api.example.test' }).show).toBe(true);
  });

  test('a stamp that is not a time is no stamp', () => {
    expect(computerHint({ ...base, stamps: { 'https://api.example.test': 'soon' } }).show).toBe(true);
  });

  test('paired with another host, or rejected: shown, since sessions of this host cannot reach it', () => {
    expect(computerHint({ ...base, here: 'other_host' }).show).toBe(true);
    expect(computerHint({ ...base, here: 'needs_reconnect' }).show).toBe(true);
  });

  test('never when connected, never in command mode or without a TTY, never inside a session', () => {
    expect(computerHint({ ...base, here: 'connected' })).toEqual({ show: false, stamps: {} });
    expect(computerHint({ ...base, interactive: false })).toEqual({ show: false, stamps: {} });
    expect(computerHint({ ...base, inSession: true })).toEqual({ show: false, stamps: {} });
  });
});
