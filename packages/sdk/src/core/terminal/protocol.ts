/**
 * The terminal wire, protocol v2: the WebSocket between a terminal client and
 * kortixd on `GET /kortix/pty/<id>/connect`. Binary frames are terminal bytes
 * with absolute offsets; text frames are the JSON control messages below. The
 * rules are in `.agents/skills/learnings/work/local-terminal/terminal-protocol.md`.
 *
 * A client that reconnects must leave its local terminal in the state the
 * remote program expects. So this file also holds the mode tracker both sides
 * run over the output bytes, the bytes that move a terminal from one set of
 * modes to another, and the filter that removes requests from replayed output.
 *
 * kortixd bundles this file into the guest binary, and `@kortix/sdk` holds a
 * byte-identical copy (`packages/sdk/src/core/terminal/protocol.ts`, kept equal
 * by `protocol.test.ts` next to it). So it imports nothing, and it runs
 * unchanged in a browser, Bun and Node.
 */

export const TERMINAL_PROTOCOL_VERSION = 2;
/** Output bytes the daemon keeps per terminal for a resume. */
export const TERMINAL_RING_BYTES = 4 * 1024 * 1024;
/** The most a fresh attach replays. */
export const TERMINAL_FRESH_REPLAY_BYTES = 64 * 1024;
/** The daemon never sends more than this beyond the client's last acknowledged offset. */
export const TERMINAL_WINDOW_BYTES = 1024 * 1024;
/** A client acknowledges every this many bytes, and when output goes quiet. */
export const TERMINAL_ACK_EVERY_BYTES = 128 * 1024;
export const TERMINAL_PING_MS = 2000;
/** No frame for this long after a ping: the connection is dead. */
export const TERMINAL_DEAD_AFTER_MS = 6000;
/** WebSocket close code: a newer connection of the same window took over. */
export const TERMINAL_CLOSE_SUPERSEDED = 4409;
/** The `GET /kortix/health` capability of a daemon that serves this protocol. */
export const TERMINAL_RESUME_CAPABILITY = 'terminal.resume';

/** The largest `cols` or `rows` a client may ask for. */
const MAX_SIZE = 1000;
const MAX_EPOCH_LENGTH = 128;
/** `<window>.<n>`: the window id and its connection number. */
const CLIENT_ID = /^([A-Za-z0-9_-]{1,64})\.([0-9]{1,9})$/;

// ─── Modes ──────────────────────────────────────────────────────────────────

/** The terminal modes a program can leave on. */
export interface TerminalModes {
  /**
   * Enabled DEC private modes among 9, 1000, 1001, 1002, 1003; sorted
   * ascending. The tracker holds at most one.
   */
  mouse: number[];
  /** Among 1005, 1006, 1015, 1016; sorted ascending. The tracker holds at most one. */
  mouseEncoding: number[];
  /** Focus reporting, `?1004`. */
  focus: boolean;
  /** `?2004`. */
  bracketedPaste: boolean;
  /** The mode that entered the alternate screen; 0 on the main screen. */
  altScreen: 0 | 47 | 1047 | 1049;
  /** `?25` low. */
  cursorHidden: boolean;
  /** `?1`. */
  appCursorKeys: boolean;
  /** `ESC =` on, `ESC >` off. */
  appKeypad: boolean;
  /** `?2031`. */
  colorSchemeReports: boolean;
  /**
   * The kitty keyboard protocol flags, oldest entry first. `CSI > flags u`
   * pushes, `CSI < n u` pops, `CSI = flags ; mode u` changes the top entry.
   * At most 16 deep. This is one stack: a terminal keeps one per screen, and
   * the tracker does not follow the second.
   */
  keyboardStack: number[];
  /** `CSI > 4 ; n m` sets n; `CSI > 4 m` resets to 0. */
  modifyOtherKeys: number;
}

const MOUSE_MODES: readonly number[] = [9, 1000, 1001, 1002, 1003];
const MOUSE_ENCODINGS: readonly number[] = [1005, 1006, 1015, 1016];
const KEYBOARD_STACK_DEPTH = 16;
/** Parameters are clamped here, so a long digit run cannot overflow. */
const MAX_PARAM = 65535;
/** A control sequence with more parameters than this is ignored. */
const MAX_PARAMS = 32;

export function initialTerminalModes(): TerminalModes {
  return {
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
  };
}

export function cloneTerminalModes(m: TerminalModes): TerminalModes {
  return {
    mouse: m.mouse.slice(),
    mouseEncoding: m.mouseEncoding.slice(),
    focus: m.focus,
    bracketedPaste: m.bracketedPaste,
    altScreen: m.altScreen,
    cursorHidden: m.cursorHidden,
    appCursorKeys: m.appCursorKeys,
    appKeypad: m.appKeypad,
    colorSchemeReports: m.colorSchemeReports,
    keyboardStack: m.keyboardStack.slice(),
    modifyOtherKeys: m.modifyOtherKeys,
  };
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function equalTerminalModes(a: TerminalModes, b: TerminalModes): boolean {
  return (
    sameNumbers(a.mouse, b.mouse) &&
    sameNumbers(a.mouseEncoding, b.mouseEncoding) &&
    a.focus === b.focus &&
    a.bracketedPaste === b.bracketedPaste &&
    a.altScreen === b.altScreen &&
    a.cursorHidden === b.cursorHidden &&
    a.appCursorKeys === b.appCursorKeys &&
    a.appKeypad === b.appKeypad &&
    a.colorSchemeReports === b.colorSchemeReports &&
    sameNumbers(a.keyboardStack, b.keyboardStack) &&
    a.modifyOtherKeys === b.modifyOtherKeys
  );
}

/** A non-negative integer a double holds exactly: an offset, a counter. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSize(value: unknown): value is number {
  return isCount(value) && value >= 1 && value <= MAX_SIZE;
}

function isEpoch(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_EPOCH_LENGTH;
}

/** A sorted list without repeats, every entry from `allowed`. The wire accepts any such list. */
function isModeList(value: unknown, allowed: readonly number[]): boolean {
  if (!Array.isArray(value)) return false;
  let last = -1;
  for (const entry of value) {
    if (typeof entry !== 'number' || !allowed.includes(entry) || entry <= last) return false;
    last = entry;
  }
  return true;
}

export function isTerminalModes(value: unknown): value is TerminalModes {
  if (typeof value !== 'object' || value === null) return false;
  const m = value as Record<string, unknown>;
  if (!isModeList(m.mouse, MOUSE_MODES) || !isModeList(m.mouseEncoding, MOUSE_ENCODINGS)) return false;
  if (
    typeof m.focus !== 'boolean' ||
    typeof m.bracketedPaste !== 'boolean' ||
    typeof m.cursorHidden !== 'boolean' ||
    typeof m.appCursorKeys !== 'boolean' ||
    typeof m.appKeypad !== 'boolean' ||
    typeof m.colorSchemeReports !== 'boolean'
  ) {
    return false;
  }
  if (m.altScreen !== 0 && m.altScreen !== 47 && m.altScreen !== 1047 && m.altScreen !== 1049) return false;
  if (!Array.isArray(m.keyboardStack) || m.keyboardStack.length > KEYBOARD_STACK_DEPTH) return false;
  for (const flags of m.keyboardStack) if (!isCount(flags) || flags > MAX_PARAM) return false;
  return isCount(m.modifyOtherKeys) && m.modifyOtherKeys <= MAX_PARAM;
}

/**
 * A copy without the modes that make a terminal send bytes when no key is
 * pressed. A client applies it while its connection is down. The mouse
 * encoding stays: it sends nothing while mouse reporting is off.
 */
export function quietTerminalModes(m: TerminalModes): TerminalModes {
  const quiet = cloneTerminalModes(m);
  quiet.mouse = [];
  quiet.focus = false;
  quiet.colorSchemeReports = false;
  return quiet;
}

// ─── Messages ───────────────────────────────────────────────────────────────

export type TerminalStartReason = 'resume' | 'fresh' | 'gap' | 'new';

/** The first frame of a connection. The binary frames after it are contiguous from `from`. */
export interface TerminalStartMessage {
  t: 'start';
  /** The terminal. */
  id: string;
  /** Its incarnation: minted when its shell is spawned. */
  epoch: string;
  /** Offset of the first binary byte that follows. */
  from: number;
  /** Offset one past the last byte the terminal has printed. */
  total: number;
  reason: TerminalStartReason;
  /** The modes at offset `from`. */
  modes: TerminalModes;
  cols: number;
  rows: number;
}

/** The shell ended. The daemon closes the socket after it. */
export interface TerminalExitMessage {
  t: 'exit';
  code: number | null;
  signal: string | null;
}

export interface TerminalPongMessage {
  t: 'pong';
  n: number;
}

/**
 * The interactive shell ended and the daemon started a new one in the same
 * terminal. The connection stays open and the bytes continue: a line that
 * says so, then the new shell's prompt. A client that only knows the messages
 * above ignores it and keeps working.
 */
export interface TerminalRestartMessage {
  t: 'restart';
  code: number | null;
  signal: string | null;
}

export type TerminalServerMessage =
  | TerminalStartMessage
  | TerminalExitMessage
  | TerminalPongMessage
  | TerminalRestartMessage;

export interface TerminalResizeMessage {
  t: 'resize';
  cols: number;
  rows: number;
}

/** The client has written every byte before `offset` to its terminal. */
export interface TerminalAckMessage {
  t: 'ack';
  offset: number;
}

export interface TerminalPingMessage {
  t: 'ping';
  n: number;
}

export type TerminalClientMessage = TerminalResizeMessage | TerminalAckMessage | TerminalPingMessage;

function parseObject(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isStartReason(value: unknown): value is TerminalStartReason {
  return value === 'resume' || value === 'fresh' || value === 'gap' || value === 'new';
}

/**
 * Reads a text frame the daemon sent. Null for anything that is not a valid
 * message: a client on an older daemon receives terminal output as text
 * frames. A field this version does not know is dropped. Never throws.
 */
export function parseTerminalServerMessage(text: string): TerminalServerMessage | null {
  const m = parseObject(text);
  if (m === null) return null;
  if (m.t === 'start') {
    if (typeof m.id !== 'string' || m.id.length === 0 || !isEpoch(m.epoch)) return null;
    if (!isCount(m.from) || !isCount(m.total) || m.from > m.total) return null;
    if (!isStartReason(m.reason) || !isTerminalModes(m.modes)) return null;
    if (!isSize(m.cols) || !isSize(m.rows)) return null;
    return {
      t: 'start',
      id: m.id,
      epoch: m.epoch,
      from: m.from,
      total: m.total,
      reason: m.reason,
      modes: cloneTerminalModes(m.modes),
      cols: m.cols,
      rows: m.rows,
    };
  }
  if (m.t === 'exit') {
    if (m.code !== null && !isCount(m.code)) return null;
    if (m.signal !== null && typeof m.signal !== 'string') return null;
    return { t: 'exit', code: m.code, signal: m.signal };
  }
  if (m.t === 'restart') {
    if (m.code !== null && !isCount(m.code)) return null;
    if (m.signal !== null && typeof m.signal !== 'string') return null;
    return { t: 'restart', code: m.code, signal: m.signal };
  }
  if (m.t === 'pong') return isCount(m.n) ? { t: 'pong', n: m.n } : null;
  return null;
}

/** Reads a text frame a client sent. Null for anything that is not a valid message. Never throws. */
export function parseTerminalClientMessage(text: string): TerminalClientMessage | null {
  const m = parseObject(text);
  if (m === null) return null;
  if (m.t === 'resize') return isSize(m.cols) && isSize(m.rows) ? { t: 'resize', cols: m.cols, rows: m.rows } : null;
  if (m.t === 'ack') return isCount(m.offset) ? { t: 'ack', offset: m.offset } : null;
  if (m.t === 'ping') return isCount(m.n) ? { t: 'ping', n: m.n } : null;
  return null;
}

// ─── Connect query ──────────────────────────────────────────────────────────

export interface TerminalConnectParams {
  /** `<window>.<n>`: a random id for the client window, and its connection number from 1. */
  client: string;
  cols: number;
  rows: number;
  /** A resume: the offset of the next byte the client needs. Present with `epoch`, or not at all. */
  from?: number;
  /** A resume: the epoch the client was reading. */
  epoch?: string;
}

/**
 * The query string of a connect, without the `?`. `from` and `epoch` are sent
 * only as a pair: one without the other builds a fresh attach.
 */
export function buildTerminalConnectQuery(params: TerminalConnectParams): string {
  let query = `v=${TERMINAL_PROTOCOL_VERSION}&client=${encodeURIComponent(params.client)}&cols=${params.cols}&rows=${params.rows}`;
  if (params.from !== undefined && params.epoch !== undefined) {
    query += `&from=${params.from}&epoch=${encodeURIComponent(params.epoch)}`;
  }
  return query;
}

/** Plain decimal digits only: `Number()` would also read `1e3`, `0x10` and ` 7`. */
function parseDecimal(text: string | null, maxDigits: number): number | null {
  if (text === null || text.length === 0 || text.length > maxDigits) return null;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  return Number(text);
}

/**
 * Reads a connect query. Null when `v` is not this protocol, when a field is
 * invalid, or when only one of `from` and `epoch` is present.
 */
export function parseTerminalConnectQuery(search: URLSearchParams): TerminalConnectParams | null {
  if (search.get('v') !== String(TERMINAL_PROTOCOL_VERSION)) return null;
  const client = search.get('client');
  if (client === null || !CLIENT_ID.test(client)) return null;
  const cols = parseDecimal(search.get('cols'), 4);
  const rows = parseDecimal(search.get('rows'), 4);
  if (!isSize(cols) || !isSize(rows)) return null;
  const fromText = search.get('from');
  const epoch = search.get('epoch');
  if (fromText === null && epoch === null) return { client, cols, rows };
  const from = parseDecimal(fromText, 16);
  if (!isCount(from) || !isEpoch(epoch)) return null;
  return { client, cols, rows, from, epoch };
}

/**
 * Splits `<window>.<n>`. An id that is not valid gets the number 0: every
 * valid connection number is higher, so it supersedes nothing.
 */
export function splitTerminalClientId(client: string): { window: string; n: number } {
  const match = CLIENT_ID.exec(client);
  if (match === null) return { window: client, n: 0 };
  return { window: match[1]!, n: Number(match[2]) };
}

// ─── Mode tracker ───────────────────────────────────────────────────────────

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;

const GROUND = 0;
const ESCAPE = 1;
const ESCAPE_INTERMEDIATE = 2;
const CSI = 3;
const OSC = 4;
/** DCS, APC, PM and SOS: only ST ends them. */
const STRING = 5;

/**
 * Follows the modes of a terminal over the bytes written to it. The daemon
 * runs one over every output byte, and a client over every byte it writes to
 * its local terminal.
 *
 * It is a streaming parser: a sequence split across `observe` calls reads the
 * same as one that arrives whole. It never throws, whatever the bytes.
 */
export class TerminalModeTracker {
  private current: TerminalModes;
  private state = GROUND;
  /** Continuation bytes the UTF-8 character in progress still needs. Ground state only. */
  private utf8 = 0;
  /** The private marker of the CSI in progress (`?`, `>`, `<` or `=`), or 0. */
  private prefix = 0;
  /** Its intermediate byte, 0 for none, -1 for more than one. */
  private intermediate = 0;
  private params: number[] = [];
  /** The parameter being read, -1 while it has no digit. */
  private param = -1;
  /** The CSI in progress is malformed: it runs to its final byte and applies nothing. */
  private malformed = false;
  /** No parameter, marker or intermediate byte has arrived yet. */
  private csiEmpty = true;

  constructor(initial?: TerminalModes) {
    this.current = initial ? cloneTerminalModes(initial) : initialTerminalModes();
  }

  /** A copy of the modes after the bytes seen so far. */
  get modes(): TerminalModes {
    return cloneTerminalModes(this.current);
  }

  /**
   * True when the bytes seen so far end between sequences and between
   * characters. A stream cut at such an offset replays cleanly, so the daemon
   * trims its ring only there.
   */
  get atBoundary(): boolean {
    return this.state === GROUND && this.utf8 === 0;
  }

  observe(bytes: Uint8Array): void {
    let state = this.state;
    let utf8 = this.utf8;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      if (state === GROUND) {
        if (b < 0x80) {
          utf8 = 0;
          if (b === ESC) state = ESCAPE;
        } else if (b < 0xc0) {
          if (utf8 > 0) utf8--;
        } else if (b < 0xe0) {
          // 0xC0 and 0xC1 start no character.
          utf8 = b >= 0xc2 ? 1 : 0;
        } else if (b < 0xf0) {
          utf8 = 2;
        } else {
          utf8 = b <= 0xf4 ? 3 : 0;
        }
        continue;
      }
      if (b === CAN || b === SUB) {
        state = GROUND;
        continue;
      }
      if (b === ESC) {
        // Inside a string this is ST when `\` follows, and a new sequence
        // otherwise. The escape state reads both: `\` is a final byte there.
        state = ESCAPE;
        continue;
      }
      if (state === OSC) {
        if (b === BEL) state = GROUND;
        continue;
      }
      if (state === STRING) continue;
      if (b >= 0x80) {
        // Not a byte of an escape or control sequence: the sequence ends and
        // the byte is read again as text.
        state = GROUND;
        i--;
        continue;
      }
      // A C0 control or DEL inside a sequence does not end it.
      if (b < 0x20 || b === 0x7f) continue;
      if (state === CSI) {
        if (b >= 0x40) {
          this.pushParam();
          if (!this.malformed) this.dispatchCsi(b);
          state = GROUND;
        } else {
          this.collectCsi(b);
        }
      } else if (b < 0x30) {
        state = ESCAPE_INTERMEDIATE;
      } else if (state === ESCAPE) {
        state = this.dispatchEscape(b);
      } else {
        // The final byte of an escape with an intermediate, such as `ESC ( B`.
        state = GROUND;
      }
    }
    this.state = state;
    this.utf8 = utf8;
  }

  /** The byte after ESC, 0x30–0x7E. Returns the next state. */
  private dispatchEscape(b: number): number {
    switch (b) {
      case 0x5b: // [
        this.prefix = 0;
        this.intermediate = 0;
        this.params.length = 0;
        this.param = -1;
        this.malformed = false;
        this.csiEmpty = true;
        return CSI;
      case 0x5d: // ]
        return OSC;
      case 0x50: // P, DCS
      case 0x58: // X, SOS
      case 0x5e: // ^, PM
      case 0x5f: // _, APC
        return STRING;
      case 0x3d: // =
        this.current.appKeypad = true;
        return GROUND;
      case 0x3e: // >
        this.current.appKeypad = false;
        return GROUND;
      case 0x63: // c, RIS: every mode resets and the terminal returns to the main screen.
        this.current = initialTerminalModes();
        return GROUND;
      default:
        return GROUND;
    }
  }

  /** A parameter, marker or intermediate byte of a CSI, 0x20–0x3F. */
  private collectCsi(b: number): void {
    if (b < 0x30) {
      this.intermediate = this.intermediate === 0 ? b : -1;
    } else if (this.intermediate !== 0) {
      // A parameter byte after an intermediate byte.
      this.malformed = true;
    } else if (b <= 0x39) {
      this.param = this.param < 0 ? b - 0x30 : Math.min(this.param * 10 + (b - 0x30), MAX_PARAM);
    } else if (b === 0x3b) {
      this.pushParam();
    } else if (b === 0x3a) {
      // Sub-parameters: no sequence read here has them.
      this.malformed = true;
    } else if (this.csiEmpty) {
      this.prefix = b;
    } else {
      // A private marker is the first byte or nothing.
      this.malformed = true;
    }
    this.csiEmpty = false;
  }

  private pushParam(): void {
    if (this.params.length >= MAX_PARAMS) this.malformed = true;
    else this.params.push(this.param);
    this.param = -1;
  }

  private dispatchCsi(final: number): void {
    const m = this.current;
    const p0 = this.params[0] ?? -1;
    const p1 = this.params[1] ?? -1;
    if (this.prefix === 0x3f) {
      // CSI ? Pm h and CSI ? Pm l
      if (this.intermediate === 0 && (final === 0x68 || final === 0x6c)) {
        for (const mode of this.params) this.setPrivateMode(mode, final === 0x68);
      }
      return;
    }
    if (this.intermediate !== 0) {
      // CSI ! p, DECSTR. xterm (`ReallyReset`, soft) shows the cursor and
      // resets the cursor keys, the keypad and the key modifier options. It
      // keeps mouse reporting and its encoding, focus reporting, bracketed
      // paste and the alternate screen: only RIS resets those.
      if (this.intermediate === 0x21 && this.prefix === 0 && final === 0x70) {
        m.cursorHidden = false;
        m.appCursorKeys = false;
        m.appKeypad = false;
        m.modifyOtherKeys = 0;
      }
      return;
    }
    if (final === 0x75) {
      // u: the keyboard protocol
      if (this.prefix === 0x3e) this.pushKeyboardFlags(Math.max(p0, 0));
      else if (this.prefix === 0x3c) m.keyboardStack.length = Math.max(0, m.keyboardStack.length - Math.max(p0, 1));
      else if (this.prefix === 0x3d) this.setKeyboardFlags(Math.max(p0, 0), Math.max(p1, 1));
    } else if (this.prefix === 0x3e && final === 0x6d) {
      // CSI > Pp ; Pv m, key modifier options. Resource 4 is modifyOtherKeys.
      // Without a value the resource resets; without any parameter all reset.
      if (p0 === 4) m.modifyOtherKeys = Math.max(p1, 0);
      else if (p0 < 0 && this.params.length === 1) m.modifyOtherKeys = 0;
    } else if (this.prefix === 0x3e && final === 0x6e) {
      // CSI > 4 n disables modifyOtherKeys.
      if (p0 === 4) m.modifyOtherKeys = 0;
    }
  }

  private setPrivateMode(mode: number, on: boolean): void {
    const m = this.current;
    switch (mode) {
      case 1:
        m.appCursorKeys = on;
        break;
      case 25:
        m.cursorHidden = !on;
        break;
      case 9:
      case 1000:
      case 1001:
      case 1002:
      case 1003:
        // xterm holds one mouse mode: a set replaces it, and a reset of any of the five turns reporting off.
        m.mouse = on ? [mode] : [];
        break;
      case 1004:
        m.focus = on;
        break;
      case 1005:
      case 1006:
      case 1015:
      case 1016:
        // xterm holds one mouse encoding: a set replaces it, and a reset clears only the encoding it names.
        if (on) m.mouseEncoding = [mode];
        else m.mouseEncoding = m.mouseEncoding.filter((encoding) => encoding !== mode);
        break;
      case 47:
      case 1047:
      case 1049:
        // A second enter keeps the first number. Any of the three leaves.
        if (!on) m.altScreen = 0;
        else if (m.altScreen === 0) m.altScreen = mode;
        break;
      case 2004:
        m.bracketedPaste = on;
        break;
      case 2031:
        m.colorSchemeReports = on;
        break;
    }
  }

  private pushKeyboardFlags(flags: number): void {
    const stack = this.current.keyboardStack;
    stack.push(flags);
    // A push on a full stack drops the oldest entry.
    if (stack.length > KEYBOARD_STACK_DEPTH) stack.shift();
  }

  /** `CSI = flags ; mode u`: 1 replaces the top entry, 2 sets the given bits, 3 clears them. */
  private setKeyboardFlags(flags: number, mode: number): void {
    if (mode > 3) return;
    const stack = this.current.keyboardStack;
    const top = stack.length > 0 ? stack[stack.length - 1]! : 0;
    const next = mode === 1 ? flags : mode === 2 ? top | flags : top & ~flags;
    if (stack.length > 0) stack[stack.length - 1] = next;
    // On an empty stack the terminal still takes the flags. An entry records
    // them, so a later delta turns them off.
    else if (next !== 0) stack.push(next);
  }
}

// ─── Mode delta ─────────────────────────────────────────────────────────────

function privateMode(mode: number, on: boolean): string {
  return `\x1b[?${mode}${on ? 'h' : 'l'}`;
}

/**
 * The bytes that move a real terminal from the modes `from` to the modes
 * `to`. Nothing when they are equal. The bytes never clear the screen or move
 * the cursor, except by leaving or entering the alternate screen.
 *
 * The order is fixed:
 * 1. Pop the keyboard stack of `from`. A terminal keeps one stack per screen,
 *    so the pop runs before the screen changes.
 * 2. Leave the alternate screen with the mode that entered it, then enter it
 *    with the mode of `to`.
 * 3. Reports off: mouse, focus, color scheme.
 * 4. The mouse encoding.
 * 5. Cursor keys, keypad, cursor visibility, bracketed paste, modifyOtherKeys.
 * 6. Reports on: mouse, focus, color scheme. Last, so the terminal sends no
 *    report before the rest is in place.
 * 7. Push the keyboard stack of `to`.
 *
 * A change away from a mouse mode or a mouse encoding resets every mode of
 * that group that `to` does not hold, not only the one in `from`. Some
 * terminals keep one flag per mode where xterm keeps one mode: a program that
 * set three modes left three flags on, and this clears all of them.
 */
export function terminalModeDelta(from: TerminalModes, to: TerminalModes): Uint8Array {
  const screenChanges = from.altScreen !== to.altScreen;
  const stackChanges = screenChanges || !sameNumbers(from.keyboardStack, to.keyboardStack);
  const mouseChanges = !sameNumbers(from.mouse, to.mouse);
  const encodingChanges = !sameNumbers(from.mouseEncoding, to.mouseEncoding);
  let out = '';

  if (stackChanges && from.keyboardStack.length > 0) out += `\x1b[<${from.keyboardStack.length}u`;

  if (screenChanges) {
    if (from.altScreen !== 0) out += privateMode(from.altScreen, false);
    if (to.altScreen !== 0) out += privateMode(to.altScreen, true);
  }

  if (mouseChanges && from.mouse.length > 0) {
    for (const mode of MOUSE_MODES) if (!to.mouse.includes(mode)) out += privateMode(mode, false);
  }
  if (from.focus && !to.focus) out += privateMode(1004, false);
  if (from.colorSchemeReports && !to.colorSchemeReports) out += privateMode(2031, false);

  if (encodingChanges) {
    if (from.mouseEncoding.length > 0) {
      for (const mode of MOUSE_ENCODINGS) if (!to.mouseEncoding.includes(mode)) out += privateMode(mode, false);
    }
    for (const mode of to.mouseEncoding) out += privateMode(mode, true);
  }

  if (from.appCursorKeys !== to.appCursorKeys) out += privateMode(1, to.appCursorKeys);
  if (from.appKeypad !== to.appKeypad) out += to.appKeypad ? '\x1b=' : '\x1b>';
  if (from.cursorHidden !== to.cursorHidden) out += privateMode(25, !to.cursorHidden);
  if (from.bracketedPaste !== to.bracketedPaste) out += privateMode(2004, to.bracketedPaste);
  if (from.modifyOtherKeys !== to.modifyOtherKeys) {
    // Without a value the terminal returns to the user's own setting.
    out += to.modifyOtherKeys === 0 ? '\x1b[>4m' : `\x1b[>4;${to.modifyOtherKeys}m`;
  }

  if (mouseChanges) for (const mode of to.mouse) out += privateMode(mode, true);
  if (!from.focus && to.focus) out += privateMode(1004, true);
  if (!from.colorSchemeReports && to.colorSchemeReports) out += privateMode(2031, true);

  if (stackChanges) for (const flags of to.keyboardStack) out += `\x1b[>${flags}u`;

  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i);
  return bytes;
}

// ─── Query stripper ─────────────────────────────────────────────────────────

const ENQ = 0x05;

const Q_GROUND = 0;
/** ESC is held; the next byte says what the sequence is. */
const Q_ESCAPE = 1;
/** A CSI is held up to its final byte. */
const Q_CSI = 2;
/** `ESC P` is held until its first bytes say whether it is a request. */
const Q_DCS = 3;
/** A string is held: an OSC that may be a request, or a string that is one. */
const Q_HOLD = 4;
/** A held string, after an ESC that may start its ST. */
const Q_HOLD_ESCAPE = 5;
/** A string that is not a request: its bytes pass as they arrive. */
const Q_PASS = 6;

/** A held string that reaches this size is settled: an undecided one passes. */
const HOLD_MAX = 4096;
const CSI_HOLD_MAX = 256;
/** `CSI Ps t` window reports. */
const WINDOW_REPORTS: readonly number[] = [11, 13, 14, 15, 16, 18, 19, 20, 21];

/** True when a complete CSI, from ESC to its final byte, asks the terminal for an answer. */
function isCsiRequest(held: readonly number[]): boolean {
  let prefix = 0;
  let intermediate = 0;
  /** The first parameter: -1 when absent. */
  let first = -1;
  let params = 0;
  let empty = true;
  let opened = false;
  for (let i = 1; i < held.length - 1; i++) {
    const b = held[i]!;
    if (b < 0x20 || b === 0x7f) continue;
    if (!opened) {
      // The `[`.
      opened = true;
      continue;
    }
    if (b < 0x30) {
      intermediate = intermediate === 0 ? b : -1;
    } else if (intermediate !== 0 || b === 0x3a) {
      return false;
    } else if (b <= 0x39) {
      if (params === 0) first = first < 0 ? b - 0x30 : Math.min(first * 10 + (b - 0x30), MAX_PARAM);
    } else if (b === 0x3b) {
      params++;
    } else if (empty) {
      prefix = b;
    } else {
      return false;
    }
    empty = false;
  }
  const plain = intermediate === 0;
  switch (held[held.length - 1]) {
    case 0x6e: // n: DSR 5 and 6, and every DEC status request. `CSI > Ps n` sets a key option.
      return plain && (prefix === 0x3f || (prefix === 0 && (first === 5 || first === 6)));
    case 0x63: // c: primary, secondary and tertiary device attributes
      return plain && (prefix === 0 || prefix === 0x3e || prefix === 0x3d) && first <= 0;
    case 0x70: // $ p: DECRQM
      return intermediate === 0x24 && (prefix === 0 || prefix === 0x3f);
    case 0x71: // > q: XTVERSION
      return plain && prefix === 0x3e && first <= 0;
    case 0x75: // ? u: keyboard protocol flags
      return plain && prefix === 0x3f;
    case 0x74: // t: window reports
      return plain && prefix === 0 && WINDOW_REPORTS.includes(first);
    case 0x6d: // ? m: XTQMODKEYS
      return plain && prefix === 0x3f;
    case 0x78: // x: DECREQTPARM
      return plain && prefix === 0 && first <= 1;
    case 0x53: // ? S: XTSMGRAPHICS, which always answers
      return plain && prefix === 0x3f;
    case 0x77: // $ w: DECRQPSR
      return intermediate === 0x24 && prefix === 0;
    case 0x79: // * y: DECRQCRA
      return intermediate === 0x2a && prefix === 0;
    default:
      return false;
  }
}

/**
 * Removes from terminal output the sequences that ask the terminal for an
 * answer. A client runs replayed bytes through it, so its terminal does not
 * answer a question the program asked earlier.
 *
 * Removed: DSR and the DEC status requests, device attributes, DECRQM,
 * XTVERSION, the keyboard protocol query, the window reports, an OSC with a
 * `?` field, DECRQSS, XTGETTCAP, ENQ, DECID, XTQMODKEYS, DECREQTPARM,
 * XTSMGRAPHICS, DECRQPSR and DECRQCRA. Every other byte passes unchanged and
 * in order.
 *
 * It is streaming. A sequence that has not ended is held back until a later
 * `push` settles it, so a request split across pushes is still removed.
 */
export class TerminalQueryStripper {
  private state = Q_GROUND;
  /** The bytes of the sequence in progress that are not yet passed or removed. */
  private held: number[] = [];
  /** The string in progress is an OSC: BEL ends it. */
  private osc = false;
  /** The held string is a request. */
  private request = false;
  /** `ESC P` was followed by `$` or `+`. */
  private dcsMarker = false;
  /** The index of the OSC field being read. Fields are split by `;`. */
  private field = 0;
  private fieldLength = 0;
  /** The field being read is exactly `?` so far. */
  private fieldIsQuestion = false;
  /** The first OSC field as a number, -1 when it is not one. */
  private oscNumber = 0;
  private out = new Uint8Array(0);
  private length = 0;

  /**
   * Returns the bytes of `bytes` to write now, with what earlier pushes held
   * back in front. The result may be `bytes` itself when nothing is removed.
   */
  push(bytes: Uint8Array): Uint8Array {
    if (this.state === Q_GROUND && bytes.indexOf(ESC) < 0 && bytes.indexOf(ENQ) < 0) return bytes;
    // Every byte passes at most once, so this is large enough.
    this.out = new Uint8Array(this.held.length + bytes.length);
    this.length = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      if (this.state === Q_GROUND) {
        if (b === ESC) {
          this.held.push(b);
          this.state = Q_ESCAPE;
        } else if (b !== ENQ) {
          this.out[this.length++] = b;
        }
      } else if (!this.step(b)) {
        // The byte belongs to the next state: read it again there.
        i--;
      }
    }
    const result = this.out.subarray(0, this.length);
    this.out = new Uint8Array(0);
    return result;
  }

  /**
   * Returns what is held and starts over. A client calls it when the replay
   * ends: a sequence that began in the replay and ends in live output is live,
   * so its head goes to the terminal, a request included.
   */
  flush(): Uint8Array {
    const result = Uint8Array.from(this.held);
    this.held.length = 0;
    this.state = Q_GROUND;
    return result;
  }

  private pass(b: number): void {
    this.out[this.length++] = b;
  }

  private passHeld(): void {
    for (const b of this.held) this.out[this.length++] = b;
    this.held.length = 0;
  }

  /** Ends the sequence in progress: removed when it is a request, passed with `last` otherwise. */
  private settle(isRequest: boolean, last: number): void {
    if (isRequest) {
      this.held.length = 0;
    } else {
      this.passHeld();
      this.pass(last);
    }
    this.state = Q_GROUND;
  }

  /** Reads one byte outside the ground state. False when the byte must be read again. */
  private step(b: number): boolean {
    switch (this.state) {
      case Q_ESCAPE:
        this.stepEscape(b);
        return true;
      case Q_CSI:
        this.stepCsi(b);
        return true;
      case Q_DCS:
        if (!this.dcsMarker && (b === 0x24 || b === 0x2b)) {
          // `$` or `+`
          this.held.push(b);
          this.dcsMarker = true;
          return true;
        }
        if (this.dcsMarker && b === 0x71) {
          // `DCS $ q` is DECRQSS and `DCS + q` is XTGETTCAP.
          this.held.push(b);
          this.osc = false;
          this.request = true;
          this.state = Q_HOLD;
          return true;
        }
        this.passHeld();
        this.osc = false;
        this.state = Q_PASS;
        return false;
      case Q_HOLD:
        this.stepHold(b);
        return true;
      case Q_HOLD_ESCAPE:
        if (b === 0x5c) {
          // ST
          this.settle(this.request || this.fieldIsQuestion, b);
          return true;
        }
        // The string ends without ST and a new sequence starts.
        this.held.pop();
        if (this.request) this.held.length = 0;
        else this.passHeld();
        this.held.push(ESC);
        this.state = Q_ESCAPE;
        return false;
      default:
        // Q_PASS
        if (b === ESC) {
          this.held.push(b);
          this.state = Q_ESCAPE;
          return true;
        }
        this.pass(b);
        if (b === CAN || b === SUB || (this.osc && b === BEL)) this.state = Q_GROUND;
        return true;
    }
  }

  private stepEscape(b: number): void {
    // A terminal runs a C0 control inside a sequence at once, ENQ included.
    if (b === ENQ) return;
    if (b === ESC) {
      this.passHeld();
      this.held.push(b);
      return;
    }
    if (b === CAN || b === SUB) {
      this.settle(false, b);
      return;
    }
    if (b < 0x20 || b === 0x7f) {
      this.held.push(b);
      return;
    }
    switch (b) {
      case 0x5b: // [
        this.held.push(b);
        this.state = Q_CSI;
        return;
      case 0x5d: // ]
        this.held.push(b);
        this.osc = true;
        this.request = false;
        this.field = 0;
        this.fieldLength = 0;
        this.fieldIsQuestion = false;
        this.oscNumber = 0;
        this.state = Q_HOLD;
        return;
      case 0x50: // P
        this.held.push(b);
        this.dcsMarker = false;
        this.state = Q_DCS;
        return;
      case 0x58: // X, SOS
      case 0x5e: // ^, PM
      case 0x5f: // _, APC
        this.passHeld();
        this.pass(b);
        this.osc = false;
        this.state = Q_PASS;
        return;
      case 0x5a: // Z, DECID
        this.settle(true, b);
        return;
      default:
        this.settle(false, b);
    }
  }

  private stepCsi(b: number): void {
    if (b === ENQ) return;
    if (b === ESC) {
      // The CSI is cut short. It passes as it is and a new sequence starts.
      this.passHeld();
      this.held.push(b);
      this.state = Q_ESCAPE;
      return;
    }
    if (b === CAN || b === SUB || b >= 0x80) {
      this.settle(false, b);
      return;
    }
    if (b >= 0x40 && b <= 0x7e) {
      this.held.push(b);
      if (isCsiRequest(this.held)) this.held.length = 0;
      else this.passHeld();
      this.state = Q_GROUND;
      return;
    }
    if (this.held.length >= CSI_HOLD_MAX) this.settle(false, b);
    else this.held.push(b);
  }

  private stepHold(b: number): void {
    if (b === ESC) {
      // Kept past HOLD_MAX too: the next byte removes it or ends the string.
      this.held.push(b);
      this.state = Q_HOLD_ESCAPE;
      return;
    }
    if (b === CAN || b === SUB) {
      // The abort byte goes with a request: the terminal acts on neither.
      this.settle(this.request, b);
      return;
    }
    if (this.osc && b === BEL) {
      this.settle(this.request || this.fieldIsQuestion, b);
      return;
    }
    if (this.osc && !this.request) {
      if (b === 0x3b) {
        if (this.fieldIsQuestion) {
          this.request = true;
        } else if (this.field === 0 && this.fieldLength > 0 && this.oscNumber >= 0 && this.oscNumber <= 2) {
          // OSC 0, 1 and 2 set a title. They have no request form and the
          // title is free text, so the rest passes as it arrives.
          this.passHeld();
          this.pass(b);
          this.state = Q_PASS;
          return;
        }
        this.field++;
        this.fieldLength = 0;
        this.fieldIsQuestion = false;
      } else {
        this.fieldLength++;
        this.fieldIsQuestion = this.fieldLength === 1 && b === 0x3f;
        if (this.field === 0) {
          const digit = b >= 0x30 && b <= 0x39 && this.oscNumber >= 0;
          this.oscNumber = digit ? Math.min(this.oscNumber * 10 + (b - 0x30), MAX_PARAM) : -1;
        }
      }
    }
    if (this.held.length < HOLD_MAX) {
      this.held.push(b);
    } else if (!this.request) {
      // Too long to be a request: no request has its first `?` field this far in.
      this.passHeld();
      this.pass(b);
      this.state = Q_PASS;
    }
    // A request longer than HOLD_MAX: the rest is removed, and `flush` returns only its head.
  }
}
