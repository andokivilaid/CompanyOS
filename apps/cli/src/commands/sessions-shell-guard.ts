/**
 * The terminal guard of `kortix sessions shell`. The command puts the local
 * terminal in raw mode and lets a remote program change its modes (mouse
 * reporting, the alternate screen). A terminal left that way looks broken, so
 * the guard restores it on every way out of the process, exactly once.
 *
 * Stdin, the writer and the process are injected: the test drives every exit
 * path without a real terminal.
 */

/** The part of `process` the guard uses. */
export interface TerminalGuardProcess {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code: number): void;
}

export interface TerminalGuardOptions {
  stdin: { isTTY?: boolean; setRawMode?(on: boolean): unknown };
  /** An unbuffered write to the local terminal. */
  write(bytes: Uint8Array): void;
  process: TerminalGuardProcess;
  /** The bytes that return the terminal to the state before the attach. Asked once. */
  resetBytes(): Uint8Array;
  /** The window closed. Leave without ending the remote shell. */
  onHangup?(): void;
  /** Work to finish before a signal ends the process. The guard waits at most 2 s. */
  cleanup?(): Promise<void>;
  /** An uncaught error, after the terminal is restored. */
  onError?(error: unknown): void;
  /** Test seam for the cleanup limit. */
  setTimeout?(fn: () => void, ms: number): unknown;
}

export interface TerminalGuard {
  /** Writes the reset bytes and leaves raw mode. The first call does it; later calls do nothing. */
  restore(): void;
  readonly restored: boolean;
}

const CLEANUP_LIMIT_MS = 2000;

/** The exit code of a process a signal ended: 128 plus the signal number. */
const SIGNAL_EXIT: ReadonlyArray<readonly [string, number]> = [
  ['SIGHUP', 129],
  ['SIGINT', 130],
  ['SIGQUIT', 131],
  ['SIGTERM', 143],
];

/**
 * Turns raw mode on when stdin is a terminal, and restores the terminal on
 * every exit path: `restore()`, `process.exit`, SIGTERM, SIGHUP, SIGQUIT,
 * SIGINT, an uncaught exception and an unhandled rejection.
 */
export function installTerminalGuard(options: TerminalGuardOptions): TerminalGuard {
  const proc = options.process;
  const raw = options.stdin.isTTY === true && typeof options.stdin.setRawMode === 'function';
  let restored = false;
  const listeners: Array<readonly [string, (...args: unknown[]) => void]> = [];

  function setRaw(on: boolean): void {
    try {
      options.stdin.setRawMode?.(on);
    } catch {
      // The terminal is gone.
    }
  }

  function listen(event: string, listener: (...args: unknown[]) => void): void {
    listeners.push([event, listener]);
    proc.on(event, listener);
  }

  function restore(): void {
    if (restored) return;
    restored = true;
    try {
      const bytes = options.resetBytes();
      if (bytes.length > 0) options.write(bytes);
    } catch {
      // A closed window refuses the write. Raw mode is still left below.
    }
    if (raw) setRaw(false);
    for (const [event, listener] of listeners) proc.removeListener(event, listener);
  }

  /** Restores, waits for the cleanup within its limit, and ends the process. */
  function leave(code: number): void {
    restore();
    if (!options.cleanup) {
      proc.exit(code);
      return;
    }
    let exited = false;
    const exit = () => {
      if (exited) return;
      exited = true;
      proc.exit(code);
    };
    const wait = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    wait(exit, CLEANUP_LIMIT_MS);
    try {
      options.cleanup().then(exit, exit);
    } catch {
      exit();
    }
  }

  function crash(error: unknown): void {
    restore();
    try {
      options.onError?.(error);
    } catch {
      // Reporting must not stop the exit.
    }
    proc.exit(1);
  }

  if (raw) setRaw(true);

  listen('exit', restore);
  for (const [signal, code] of SIGNAL_EXIT) {
    listen(signal, () => {
      // The window closed: the remote shell keeps running.
      if (signal === 'SIGHUP') {
        try {
          options.onHangup?.();
        } catch {
          // The restore below still runs.
        }
      }
      leave(code);
    });
  }
  listen('uncaughtException', crash);
  listen('unhandledRejection', crash);
  // A stopped process comes back with the terminal in cooked mode. The driver
  // skips a mode it believes is set, so raw mode goes off and on again.
  listen('SIGCONT', () => {
    if (!raw || restored) return;
    setRaw(false);
    setRaw(true);
  });

  return {
    restore,
    get restored() {
      return restored;
    },
  };
}

/**
 * Writes all of `bytes` through a synchronous `write`, which may take part of
 * them. `EAGAIN` (a full pipe) is retried after `pause`, for at most 5 s.
 * False when the destination is gone or stays full.
 */
export function writeAllSync(
  bytes: Uint8Array,
  write: (bytes: Uint8Array, offset: number, length: number) => number,
  pause: () => void,
): boolean {
  let offset = 0;
  let retries = 0;
  while (offset < bytes.length) {
    try {
      offset += write(bytes, offset, bytes.length - offset);
      retries = 0;
    } catch (error) {
      if ((error as { code?: string }).code !== 'EAGAIN' || retries >= 2500) return false;
      retries += 1;
      pause();
    }
  }
  return true;
}
