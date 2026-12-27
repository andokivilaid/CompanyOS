/**
 * The pure pieces of `kortix sessions shell`: the argument grammar, the
 * command line of a command terminal, the exit code, the window title, the
 * keys that leave a dead session, and the sandbox state for the attach probe.
 * Nothing here touches the terminal or the network, so each piece has a unit
 * test.
 */
import type { TerminalAttachEnd, TerminalAttachStatus } from '@kortix/sdk';

import type { ComputerHere } from './computer.ts';

import { takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { DORMANT_SESSION_STATUSES } from '../session-runtime.ts';

// ── Arguments ───────────────────────────────────────────────────────────────

export type ShellCtxOpts = { projectArg?: string; hostArg?: string };

export type ShellInvocation =
  | { kind: 'error'; message: string }
  /** `ls` and `kill`: the session's terminals, without an attach. */
  | { kind: 'pty'; sub: 'ls' | 'kill'; sessionArg?: string; ptyId?: string; json: boolean; opts: ShellCtxOpts }
  | { kind: 'attach'; sessionArg?: string; wantNew: boolean; opts: ShellCtxOpts }
  /** `-- <command…>`: one command in a new terminal. */
  | { kind: 'exec'; sessionArg?: string; command: string[]; opts: ShellCtxOpts };

/** Reads the arguments after `sessions shell`. Help flags are handled before. */
export function parseShellArgv(argv: readonly string[]): ShellInvocation {
  const error = (message: string): ShellInvocation => ({ kind: 'error', message });
  // Everything after the first `--` is the command, never an option of the CLI.
  const separator = argv.indexOf('--');
  const rest = separator < 0 ? [...argv] : argv.slice(0, separator);
  const command = separator < 0 ? null : argv.slice(separator + 1);

  const opts: ShellCtxOpts = {};
  try {
    const projectArg = takeFlagValue(rest, ['--project', '--workspace']);
    const hostArg = takeFlagValue(rest, ['--host']);
    if (projectArg !== undefined) opts.projectArg = projectArg;
    if (hostArg !== undefined) opts.hostArg = hostArg;
  } catch (err) {
    return error((err as Error).message);
  }
  const wantNew = takeFlagBool(rest, ['--new']);
  const json = takeFlagBool(rest, ['--json']);
  const unknown = rest.find((arg) => arg.startsWith('-'));
  if (unknown !== undefined) return error(`unknown option "${unknown}"`);

  // `ls` and `kill` come with or without a session id.
  const subAt = rest.findIndex((arg) => arg === 'ls' || arg === 'kill');
  if (subAt === 0 || subAt === 1) {
    const sub = rest[subAt] as 'ls' | 'kill';
    if (command !== null) {
      return error(`\`${sub}\` takes no command. Run it as \`kortix sessions shell <session-id> -- ${sub}\`.`);
    }
    return { kind: 'pty', sub, sessionArg: subAt === 1 ? rest[0] : undefined, ptyId: rest[subAt + 1], json, opts };
  }
  if (rest.length > 1) return error('Pass at most one session id.');
  if (command !== null) {
    if (command.length === 0) return error('Pass a command after `--`.');
    return { kind: 'exec', sessionArg: rest[0], command, opts };
  }
  return { kind: 'attach', sessionArg: rest[0], wantNew, opts };
}

// ── The command line of a command terminal ──────────────────────────────────

/** One argument as a POSIX shell word. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/.:=@%+,-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * The script a command terminal runs: the command and nothing else. Every
 * argument stays one argument. Nothing the CLI adds travels in the terminal's
 * byte stream.
 */
export function commandScript(command: readonly string[]): string {
  return command.map(shellQuote).join(' ');
}

/** The one line for `-- <command>` on a sandbox whose daemon cannot resume a terminal. */
export function olderDaemonLine(sessionId: string): string {
  return (
    "This session's sandbox runs an older daemon that cannot run a command this way. " +
    `Restart the session, or use an interactive shell: kortix sessions shell ${sessionId}`
  );
}

// ── Exit code ───────────────────────────────────────────────────────────────

/** Linux signal numbers: the remote shell runs on Linux. */
const SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};

/** The exit code of the CLI for the way an attach ended. */
export function exitCodeForEnd(end: TerminalAttachEnd): number {
  if (end.kind === 'detached') return 0;
  if (end.kind === 'failed') return 1;
  if (end.code !== null) return end.code;
  const signal = end.signal === null ? undefined : SIGNAL_NUMBERS[end.signal];
  // A shell a signal ended: 128 plus the signal, as a local shell reports it.
  return signal === undefined ? 1 : 128 + signal;
}

// ── Window title ────────────────────────────────────────────────────────────

/** The title for a status, or null while nothing needs saying. */
export function titleText(session: string, status: TerminalAttachStatus): string | null {
  // A session name is free text: a control character in it must not reach the terminal.
  const name = session.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  switch (status.state) {
    case 'reconnecting':
      return `${name} · reconnecting…`;
    case 'asleep':
      return `${name} · asleep, press a key to wake it`;
    case 'waking':
      return `${name} · waking…`;
    case 'unresponsive':
      return `${name} · not answering (Ctrl-C twice to leave)`;
    default:
      return null;
  }
}

/** A reconnect shorter than this never touches the title. */
const RECONNECTING_TITLE_AFTER_MS = 1000;
const TITLE_PUSH = '\x1b[22;0t';
const TITLE_POP = '\x1b[23;0t';

/**
 * The status of the attach in the window title. Nothing is printed into the
 * stream: the title is saved on the terminal's title stack, set, and popped
 * when the attach is live again or over.
 *
 * It has no timer of its own. The attach reports `reconnecting` with 1 s down
 * only after it made the terminal safe to write to, and every other status
 * with a title comes after that step. A title written earlier could land
 * inside an escape sequence the stream left half-written.
 */
export class TitleLine {
  private shown: string | null = null;

  constructor(private readonly deps: { session: string; write(text: string): void }) {}

  status(status: TerminalAttachStatus): void {
    // A short outage shows nothing, and changes no title that is shown.
    if (status.state === 'reconnecting' && status.downMs < RECONNECTING_TITLE_AFTER_MS) return;
    const text = titleText(this.deps.session, status);
    if (text === null) this.hide();
    else this.show(text);
  }

  /** The bytes that give the window its title back: empty when none is set. */
  restore(): string {
    if (this.shown === null) return '';
    this.shown = null;
    return TITLE_POP;
  }

  private show(text: string): void {
    if (this.shown === text) return;
    const push = this.shown === null ? TITLE_PUSH : '';
    this.shown = text;
    this.deps.write(`${push}\x1b]2;${text}\x07`);
  }

  private hide(): void {
    if (this.shown === null) return;
    this.shown = null;
    this.deps.write(TITLE_POP);
  }
}

// ── Leaving a session that is not live ──────────────────────────────────────

/** Ctrl-C as a terminal sends it: the control byte, the keyboard protocol (`CSI u`), modifyOtherKeys. */
const INTERRUPT_ENCODINGS: readonly string[] = ['\x03', '\x1b[99;5u', '\x1b[27;5;99~'];

/** The number of Ctrl-C presses in one read; 0 when the read holds anything else. */
export function isInterruptKey(bytes: Uint8Array): number {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  let presses = 0;
  while (text.length > 0) {
    const encoding = INTERRUPT_ENCODINGS.find((candidate) => text.startsWith(candidate));
    if (encoding === undefined) return 0;
    text = text.slice(encoding.length);
    presses += 1;
  }
  return presses;
}

const LEAVE_WINDOW_MS = 2000;

/**
 * Two Ctrl-C within 2 s leave a session that is not live. While it is live,
 * Ctrl-C belongs to the remote shell and never counts.
 */
export function createLeaveKeys(now: () => number): { press(bytes: Uint8Array, live: boolean): boolean } {
  let last: number | null = null;
  return {
    press(bytes, live) {
      const presses = live ? 0 : isInterruptKey(bytes);
      if (presses === 0) {
        last = null;
        return false;
      }
      const at = now();
      if (presses >= 2 || (last !== null && at - last <= LEAVE_WINDOW_MS)) return true;
      last = at;
      return false;
    },
  };
}

// ── The attach probe ────────────────────────────────────────────────────────

/** HTTP statuses that say the session is not there for this person. */
const GONE_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);

/**
 * The state of the session's sandbox, from a read of the session row. A
 * session that is starting counts as running: the attach keeps trying. Any
 * failure that is not a refusal is thrown: it says nothing about the sandbox.
 */
export async function probeAnswer(
  read: () => Promise<{ status: string }>,
): Promise<'running' | 'stopped' | 'gone'> {
  try {
    const session = await read();
    return (DORMANT_SESSION_STATUSES as ReadonlySet<string>).has(session.status) ? 'stopped' : 'running';
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && GONE_STATUSES.has(status)) return 'gone';
    throw error;
  }
}

// ── Connecting this computer ────────────────────────────────────────────────

export const COMPUTER_HINT_LINE =
  'Connect this computer so the session can open its files and clipboard: kortix computer connect';

const HINT_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an attach prints the connect line, and the stamps to keep: one line
 * per host per day, only for a person at an interactive attach on a computer
 * the host's sessions cannot reach. `stamps` maps an API origin to the ISO
 * time the line was last shown there.
 */
export function computerHint(input: {
  /** An interactive attach: a TTY, and no `-- <command>`. */
  interactive: boolean;
  /** This CLI runs inside a Kortix session: there is no computer to connect. */
  inSession: boolean;
  here: ComputerHere['kind'];
  origin: string;
  stamps: Readonly<Record<string, string>>;
  now: number;
}): { show: boolean; stamps: Record<string, string> } {
  const stamps = { ...input.stamps };
  if (!input.interactive || input.inSession || input.here === 'connected') return { show: false, stamps };
  const last = Date.parse(stamps[input.origin] ?? '');
  if (Number.isFinite(last) && input.now - last < HINT_EVERY_MS) return { show: false, stamps };
  stamps[input.origin] = new Date(input.now).toISOString();
  return { show: true, stamps };
}
