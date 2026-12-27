// Which client frames of a terminal WebSocket are a person typing.
//
// A typed frame extends the sandbox deadline (`extendDeadlineOnTerminalInput`
// in forward/upstream.ts). A LEAF: it imports nothing.

/**
 * True for the daemon's PTY connect path: `/kortix/pty/<id>/connect` or
 * `/kortix/pty/connect`. Takes the canonical path, without a query.
 */
export function isTerminalConnectPath(path: string | undefined): boolean {
  return typeof path === 'string' && /^\/kortix\/pty\/(?:[^/]+\/)?connect$/.test(path);
}

// The control messages a terminal protocol v2 client sends on a timer or on a
// window change. None of them is a keystroke.
const CONTROL_TYPES: ReadonlySet<unknown> = new Set(['ack', 'ping', 'resize']);
const CONTROL_PREFIX = '{"t":"';
const CONTROL_MAX_LENGTH = 256;

/**
 * True when a client frame is terminal input.
 *
 * Every binary frame is input, and every text frame except a protocol v2
 * control message (`ack`, `ping`, `resize`). The client sends those without a
 * keystroke, so they must not keep a sandbox awake. Only a short frame with
 * the control prefix is parsed, so a paste costs one length check.
 */
export function isTerminalInputFrame(frame: string | ArrayBufferView | ArrayBuffer): boolean {
  if (typeof frame !== 'string') return true;
  if (frame.length >= CONTROL_MAX_LENGTH || !frame.startsWith(CONTROL_PREFIX)) return true;
  try {
    const message: unknown = JSON.parse(frame);
    const isControl =
      typeof message === 'object' && message !== null && CONTROL_TYPES.has((message as { t?: unknown }).t);
    return !isControl;
  } catch {
    // Not JSON: the person typed text that starts like a control message.
    return true;
  }
}
