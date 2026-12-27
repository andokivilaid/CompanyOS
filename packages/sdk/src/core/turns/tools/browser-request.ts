/**
 * The Browser connector's `request_human` call: the agent hands its browser to
 * the person for one step (a sign-in code, a payment confirmation, a captcha
 * that stays up). The transcript draws one card under that call: the reason,
 * and a Take over button that opens the session's Cloud browser panel with
 * control. The request itself is the session browser's `request`
 * (`SessionBrowser.request`, `getSessionBrowser`); the call names it by its
 * `request_id` once it answered.
 *
 * Pure data → data, no framework.
 */
import type { ToolCallBlock } from '../../session-log/types';
import { toolKind } from '../tool-kind';

interface BrowserRequestCall {
  /** What the person should do, as the agent wrote it; null when the command does not show it. */
  reason: string | null;
}

/**
 * `kortix connectors call kortix-browser request_human` at a command position:
 * the start of the line, or after `;`, `&&`, `||`, `|`, `(` or `$(`. A mention
 * inside an `echo` is not at a command position, so it asked nothing. Matched one
 * line at a time: a newline is never both a start and part of the `\s*` after it,
 * so a long run of blank lines cannot make each start rescan the rest.
 */
const REQUEST_COMMAND =
  /(?:^|[;|(]|&&|\$\()\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:[^\s;&|()'"]*\/)?kortix\s+connectors\s+call\s+kortix[-_]browser\s+request_human(?=\s|$)(.*)/;

/** `"reason":"…"` in the call's JSON arguments, escapes kept simple. */
const REASON = /"reason"\s*:\s*"((?:[^"\\]|\\.){1,400})"/;

/** The handoff id (`hnd_…`) a request answered with. */
const REQUEST_ID = /"request_id"\s*:\s*"(hnd_[0-9A-HJKMNP-TV-Z]{26})"/;

function unescape(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value;
  }
}

/** The `request_human` a call made, or null for any other call. `name` is the call's tool name, `input` its arguments. */
function browserRequestCall(name: string, input: unknown): BrowserRequestCall | null {
  if (toolKind(name) !== 'bash') return null;
  const command = typeof (input as { command?: unknown } | null)?.command === 'string' ? (input as { command: string }).command : '';
  if (!command.includes('request_human')) return null;
  let match: RegExpExecArray | null = null;
  for (const line of command.split('\n')) {
    match = REQUEST_COMMAND.exec(line);
    if (match) break;
  }
  if (!match) return null;
  const reason = REASON.exec(match[1] ?? '');
  return { reason: reason ? unescape(reason[1]!).trim() || null : null };
}

/** The request id in a `request_human` answer, or null. */
function browserRequestIdOf(text: string): string | null {
  return REQUEST_ID.exec(text)?.[1] ?? null;
}

/**
 * The `request_human` a session-log tool call made, with its request id once it answered: null
 * for any other call, and for one that failed (an error, or a shell command that exited non-zero)
 * because it asked nothing.
 */
export function toolCallBrowserRequest(
  call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>,
): { reason: string | null; requestId: string | null } | null {
  const asked = browserRequestCall(call.name, call.input);
  if (!asked) return null;
  const exit = call.result?.exit_code;
  if (call.status === 'error' || call.result?.is_error || (typeof exit === 'number' && exit !== 0)) return null;
  const text = (call.result?.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');
  const requestId = browserRequestIdOf(text);
  const reason = asked.reason ?? (/"reason"\s*:\s*"((?:[^"\\]|\\.){1,400})"/.exec(text)?.[1] ?? null);
  return { reason: reason ? unescape(reason) : null, requestId };
}
