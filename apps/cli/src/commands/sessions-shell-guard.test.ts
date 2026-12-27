import { describe, expect, test } from 'bun:test';

import { installTerminalGuard, writeAllSync, type TerminalGuardOptions } from './sessions-shell-guard.ts';

// The guard owns the last write to the terminal. Every test injects stdin, the
// writer and the process: nothing here touches the real terminal.

const RESET = new TextEncoder().encode('\x1b[?1000l');

function harness(overrides: Partial<TerminalGuardOptions> = {}, tty = true) {
  /** Everything that happened, in order. */
  const log: string[] = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const exits: number[] = [];
  let resets = 0;
  const guard = installTerminalGuard({
    stdin: {
      isTTY: tty,
      setRawMode: (on: boolean) => {
        log.push(`raw:${on}`);
      },
    },
    write: (bytes) => {
      log.push(`write:${new TextDecoder().decode(bytes)}`);
    },
    process: {
      on: (event, listener) => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      },
      removeListener: (event, listener) => {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((entry) => entry !== listener),
        );
      },
      exit: (code) => {
        exits.push(code);
        log.push(`exit:${code}`);
        // The real process emits `exit` on its way out.
        for (const listener of listeners.get('exit') ?? []) listener(code);
      },
    },
    resetBytes: () => {
      resets += 1;
      return RESET;
    },
    onHangup: () => {
      log.push('hangup');
    },
    onError: (error) => {
      log.push(`error:${(error as Error).message}`);
    },
    ...overrides,
  });
  const emit = async (event: string, ...args: unknown[]) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const listening = () => [...listeners.entries()].filter(([, list]) => list.length > 0).map(([event]) => event);
  return { guard, log, emit, exits, listening, resets: () => resets };
}

describe('installTerminalGuard', () => {
  test('turns raw mode on at the start', () => {
    const h = harness();
    expect(h.log).toEqual(['raw:true']);
    expect(h.guard.restored).toBe(false);
  });

  test('restore writes the reset bytes, then leaves raw mode, exactly once', () => {
    const h = harness();
    h.guard.restore();
    h.guard.restore();
    expect(h.log).toEqual(['raw:true', 'write:\x1b[?1000l', 'raw:false']);
    expect(h.resets()).toBe(1);
    expect(h.guard.restored).toBe(true);
    expect(h.listening()).toEqual([]);
  });

  test('every exit path restores once: process.exit', async () => {
    const h = harness();
    await h.emit('exit', 0);
    await h.emit('exit', 0);
    expect(h.log).toEqual(['raw:true', 'write:\x1b[?1000l', 'raw:false']);
  });

  for (const [signal, code] of [
    ['SIGTERM', 143],
    ['SIGQUIT', 131],
    ['SIGINT', 130],
  ] as const) {
    test(`every exit path restores once: ${signal} exits ${code}`, async () => {
      const h = harness();
      await h.emit(signal);
      expect(h.log).toEqual(['raw:true', 'write:\x1b[?1000l', 'raw:false', `exit:${code}`]);
      expect(h.resets()).toBe(1);
    });
  }

  test('SIGHUP detaches first: the remote shell keeps running', async () => {
    const h = harness();
    await h.emit('SIGHUP');
    expect(h.log).toEqual(['raw:true', 'hangup', 'write:\x1b[?1000l', 'raw:false', 'exit:129']);
  });

  test('an uncaught exception and an unhandled rejection restore, report and exit 1', async () => {
    const thrown = harness();
    await thrown.emit('uncaughtException', new Error('boom'));
    expect(thrown.log).toEqual(['raw:true', 'write:\x1b[?1000l', 'raw:false', 'error:boom', 'exit:1']);

    const rejected = harness();
    await rejected.emit('unhandledRejection', new Error('later'));
    expect(rejected.log).toEqual(['raw:true', 'write:\x1b[?1000l', 'raw:false', 'error:later', 'exit:1']);
  });

  test('a signal after the restore changes nothing more', async () => {
    const h = harness();
    await h.emit('SIGTERM');
    await h.emit('SIGTERM');
    await h.emit('SIGHUP');
    expect(h.exits).toEqual([143]);
    expect(h.resets()).toBe(1);
  });

  test('SIGCONT enters raw mode again', async () => {
    const h = harness();
    await h.emit('SIGCONT');
    expect(h.log).toEqual(['raw:true', 'raw:false', 'raw:true']);
    h.guard.restore();
    await h.emit('SIGCONT');
    expect(h.log.slice(-2)).toEqual(['write:\x1b[?1000l', 'raw:false']);
  });

  test('a signal waits for the cleanup before the exit', async () => {
    let release!: () => void;
    const h = harness({
      cleanup: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    await h.emit('SIGTERM');
    expect(h.log).toEqual(['raw:true', 'write:\x1b[?1000l', 'raw:false']);
    release();
    await h.emit('noop');
    expect(h.log.at(-1)).toBe('exit:143');
  });

  test('a cleanup that hangs or fails does not hold the exit', async () => {
    const waits: number[] = [];
    const hung = harness({
      cleanup: () => new Promise<void>(() => {}),
      setTimeout: (fn, ms) => {
        waits.push(ms);
        fn();
        return 0;
      },
    });
    await hung.emit('SIGINT');
    expect(waits).toEqual([2000]);
    expect(hung.exits).toEqual([130]);

    const failing = harness({ cleanup: async () => Promise.reject(new Error('gone')) });
    await failing.emit('SIGINT');
    expect(failing.exits).toEqual([130]);
  });

  test('without a terminal on stdin it never touches raw mode, and still restores', async () => {
    const h = harness({}, false);
    expect(h.log).toEqual([]);
    await h.emit('SIGCONT');
    await h.emit('SIGTERM');
    expect(h.log).toEqual(['write:\x1b[?1000l', 'exit:143']);
  });

  test('a write to a terminal that is gone does not stop the restore', async () => {
    const h = harness({
      write: () => {
        throw new Error('EIO');
      },
    });
    await h.emit('SIGHUP');
    expect(h.log).toEqual(['raw:true', 'hangup', 'raw:false', 'exit:129']);
  });

  test('writes nothing when there is nothing to reset', () => {
    const h = harness({ resetBytes: () => new Uint8Array(0) });
    h.guard.restore();
    expect(h.log).toEqual(['raw:true', 'raw:false']);
  });
});

describe('writeAllSync', () => {
  const data = new TextEncoder().encode('0123456789');
  const errno = (code: string) => Object.assign(new Error(code), { code });

  test('writes the rest after a partial write', () => {
    const calls: Array<[number, number]> = [];
    const ok = writeAllSync(
      data,
      (_bytes, offset, length) => {
        calls.push([offset, length]);
        return Math.min(4, length);
      },
      () => {},
    );
    expect(ok).toBe(true);
    expect(calls).toEqual([
      [0, 10],
      [4, 6],
      [8, 2],
    ]);
  });

  test('retries a full pipe after a pause', () => {
    let attempts = 0;
    let pauses = 0;
    const ok = writeAllSync(
      data,
      (_bytes, _offset, length) => {
        attempts += 1;
        if (attempts <= 2) throw errno('EAGAIN');
        return length;
      },
      () => {
        pauses += 1;
      },
    );
    expect(ok).toBe(true);
    expect(pauses).toBe(2);
  });

  test('gives up on a destination that is gone, and on one that stays full', () => {
    expect(
      writeAllSync(
        data,
        () => {
          throw errno('EPIPE');
        },
        () => {},
      ),
    ).toBe(false);
    let pauses = 0;
    expect(
      writeAllSync(
        data,
        () => {
          throw errno('EAGAIN');
        },
        () => {
          pauses += 1;
        },
      ),
    ).toBe(false);
    expect(pauses).toBe(2500);
  });
});
