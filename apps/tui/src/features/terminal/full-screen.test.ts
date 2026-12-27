import { describe, expect, test } from 'bun:test';

import {
  TERMINAL_COMMAND_USAGE,
  TerminalPositions,
  fullTerminalAtBoot,
  fullTerminalBanner,
  fullTerminalNotice,
  fullTerminalOpening,
  fullTerminalOutcome,
  fullTerminalRefusal,
  terminalCommandMode,
} from './full-screen.ts';

describe('/terminal [full]', () => {
  const MODES: [string, ReturnType<typeof terminalCommandMode>][] = [
    ['', 'panel'],
    ['   ', 'panel'],
    ['full', 'full'],
    ['  FULL ', 'full'],
    ['fullscreen', 'full'],
    ['panel', null],
    ['full now', null],
    ['ls -la', null],
  ];
  for (const [args, mode] of MODES) {
    test(`/terminal ${JSON.stringify(args)} is ${mode ?? 'a usage error'}`, () => {
      expect(terminalCommandMode(args)).toBe(mode);
    });
  }

  test('the usage line names both forms', () => {
    expect(TERMINAL_COMMAND_USAGE).toContain('/terminal full');
  });
});

describe('the full screen needs a session', () => {
  test('no session: refused with the reason, as the panel is', () => {
    expect(fullTerminalRefusal(null)).toContain('Open a session first');
    expect(fullTerminalRefusal('ses_1')).toBeNull();
  });

  // The desk flag: `kortixt --terminal` sets KORTIX_TUI_TERMINAL=1, which
  // `index.tsx` reads into `openTerminal`.
  test('--terminal opens it at boot only when boot has a session', () => {
    expect(fullTerminalAtBoot(true, 'ses_1')).toBe(true);
    expect(fullTerminalAtBoot(true, null)).toBe(false);
    expect(fullTerminalAtBoot(true, undefined)).toBe(false);
    expect(fullTerminalAtBoot(false, 'ses_1')).toBe(false);
    expect(fullTerminalAtBoot(undefined, 'ses_1')).toBe(false);
  });
});

describe('how the full screen ended', () => {
  const detached = { kind: 'detached' } as const;

  test('the runner result maps to one outcome', () => {
    expect(fullTerminalOutcome({ code: 0, end: detached, left: 'chord' })).toEqual({
      kind: 'left',
    });
    expect(fullTerminalOutcome({ code: 130, end: detached, left: 'interrupt' })).toEqual({
      kind: 'interrupted',
    });
    expect(
      fullTerminalOutcome({ code: 5, end: { kind: 'exit', code: 5, signal: null }, left: null }),
    ).toEqual({ kind: 'exited', code: 5, signal: null });
    expect(
      fullTerminalOutcome({ code: 1, end: { kind: 'failed', message: 'refused' }, left: null }),
    ).toEqual({ kind: 'failed', message: 'refused' });
    // Another connection of this window took over: the shell keeps running.
    expect(fullTerminalOutcome({ code: 0, end: detached, left: null })).toEqual({ kind: 'left' });
  });

  test('Alt+J says nothing: the person asked for it', () => {
    expect(fullTerminalNotice({ kind: 'left' })).toBeNull();
  });

  test('an exited shell is one line with the exit code', () => {
    expect(fullTerminalNotice({ kind: 'exited', code: 5, signal: null })).toEqual({
      message: 'The shell exited with code 5. /terminal starts a new one.',
      kind: 'error',
    });
    expect(fullTerminalNotice({ kind: 'exited', code: 0, signal: null })?.kind).toBe('info');
    expect(fullTerminalNotice({ kind: 'exited', code: null, signal: 'SIGKILL' })?.message).toBe(
      'The shell was ended by SIGKILL. /terminal starts a new one.',
    );
  });

  test('a failure and a Ctrl-C leave are named', () => {
    expect(fullTerminalNotice({ kind: 'failed', message: 'refused' })).toEqual({
      message: 'Terminal: refused',
      kind: 'error',
    });
    expect(fullTerminalNotice({ kind: 'interrupted' })?.message).toContain('still running');
  });
});

describe('the line before the stream', () => {
  test('names the way back, and ends the line for a raw or cooked terminal', () => {
    const banner = fullTerminalBanner('Fix the login bug');
    expect(banner).toContain('Fix the login bug');
    expect(banner).toContain('Alt+J returns to Kortix');
    expect(banner.endsWith('\r\n')).toBe(true);
  });

  test('a control character in the session name never reaches the terminal', () => {
    expect(fullTerminalBanner('a\x1b[2Jb\x07')).toContain('[Kortix · a[2Jb · ');
  });
});

describe('where the person left a terminal', () => {
  const exit = { kind: 'exit', code: 0, signal: null } as const;
  const detached = { kind: 'detached' } as const;
  const failed = { kind: 'failed', message: 'refused' } as const;
  const found = (id: string, epoch?: string) => ({ id, epoch, created: false });

  test('the first open of a terminal has no position: a fresh attach', () => {
    const positions = new TerminalPositions();
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toBeUndefined();
  });

  test('the position a run ends at is where the next open continues', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 4096 } });
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toEqual({ epoch: 'e1', offset: 4096 });
    // It stays until a run moves it: an open that fails keeps it.
    positions.record('s1', 'pty-1', { end: failed });
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toEqual({ epoch: 'e1', offset: 4096 });
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 9000 } });
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toEqual({ epoch: 'e1', offset: 9000 });
  });

  test('a list row without an epoch (an older daemon row) still continues', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 10 } });
    expect(positions.resumeFor('s1', found('pty-1'))).toEqual({ epoch: 'e1', offset: 10 });
  });

  test('a restarted shell during the run moves the position to the new shell', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 4096 } });
    // The daemon answered `new`: the run ends in the stream of another epoch.
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e2', offset: 120 } });
    expect(positions.resumeFor('s1', found('pty-1', 'e2'))).toEqual({ epoch: 'e2', offset: 120 });
  });

  test('a shell replaced while away drops the position', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 4096 } });
    expect(positions.resumeFor('s1', found('pty-1', 'e2'))).toBeUndefined();
    // Dropped for good, not skipped once.
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toBeUndefined();
  });

  test('a terminal the open had to create drops the position', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 4096 } });
    expect(positions.resumeFor('s1', { id: 'pty-2', epoch: 'e9', created: true })).toBeUndefined();
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toBeUndefined();
  });

  test('another terminal id drops the position of the one before', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 4096 } });
    expect(positions.resumeFor('s1', found('pty-2', 'e5'))).toBeUndefined();
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toBeUndefined();
  });

  test('a shell that exited has no position', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 4096 } });
    positions.record('s1', 'pty-1', { end: exit, position: { epoch: 'e1', offset: 5000 } });
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toBeUndefined();
  });

  test('sessions do not share positions', () => {
    const positions = new TerminalPositions();
    positions.record('s1', 'pty-1', { end: detached, position: { epoch: 'e1', offset: 1 } });
    positions.record('s2', 'pty-1', { end: detached, position: { epoch: 'e7', offset: 2 } });
    expect(positions.resumeFor('s2', { id: 'pty-9', created: true })).toBeUndefined();
    expect(positions.resumeFor('s1', found('pty-1', 'e1'))).toEqual({ epoch: 'e1', offset: 1 });
  });
});

describe('what an open prints before the stream', () => {
  test('the first open of a terminal prints the banner', () => {
    expect(fullTerminalOpening('Login fix', undefined)).toBe(fullTerminalBanner('Login fix'));
  });

  // The main screen still shows where the person left, cursor on the prompt
  // line: a printed line would land on it.
  test('an open that continues prints nothing', () => {
    expect(fullTerminalOpening('Login fix', { epoch: 'e1', offset: 4096 })).toBe('');
  });
});
