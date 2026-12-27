/**
 * `kortix sessions resize [<session-id>] --cpu <n> --memory <gb> --disk <gb>`:
 * give a session's computer another size (`POST …/sessions/:id/resize`). A
 * running computer restarts at it; /workspace is kept. Inside a session box the
 * id defaults to the box's own session (`KORTIX_SESSION_ID`), and the project
 * to the box's own (`KORTIX_PROJECT_ID`, through `locateSessionAnywhere`).
 */
import { emitJson, locateSessionAnywhere, surfaceApiError, takeFlagValue } from '../command-helpers.ts';
import { help, status } from '../style.ts';
import { parseCommon } from './sessions-lifecycle.ts';

const RESIZE_HELP = help`Usage: kortix sessions resize [<session-id>] [--cpu <n>] [--memory <gb>] [--disk <gb>] [options]

Give a session's computer another size. A running computer restarts at the new
size: files in /workspace are kept, processes that were running stop, and a
turn that was running continues after the restart. A session with no computer
keeps the size for its next one. The disk only grows.

Inside a session the session id defaults to this session.

Limits:
  An agent (the session's own token) resizes only its own session, up to
  8 vCPU / 16 GB / 100 GB, or the workspace default environment's size when
  that is larger. A person goes up to 16 vCPU / 32 GB / 100 GB.

Options:
  --cpu <n>         vCPU, a whole number of at least 1.
  --memory <gb>     Memory in GB, a whole number of at least 1.
  --disk <gb>       Disk in GB, a whole number; it only grows.
  --workspace <id>  Operate on this workspace id (default: linked).
  --host <name>     Operate against a non-default Kortix host.
  --json            The API's answer, verbatim.
  -h, --help        Show this help.

Needs the session owner, a workspace manager, or the session's own token.
`;

interface ResizeAnswer {
  size: { cpu: number; memoryGb: number; diskGb: number };
  restarting?: boolean;
  restarted?: boolean;
}

/** The request body of `--cpu/--memory/--disk`, or the argument error. Exported for tests. */
export function resizeBody(rest: string[]): { cpu?: number; memory?: number; disk?: number } | string {
  const body: { cpu?: number; memory?: number; disk?: number } = {};
  const flags = [
    ['--cpu', 'cpu', 'vCPU'],
    ['--memory', 'memory', 'GB'],
    ['--disk', 'disk', 'GB'],
  ] as const;
  for (const [flag, key, unit] of flags) {
    let raw: string | undefined;
    try {
      raw = takeFlagValue(rest, [flag]);
    } catch (err) {
      return (err as Error).message;
    }
    if (raw === undefined) continue;
    if (!/^\d+$/.test(raw) || Number(raw) < 1) return `${flag} takes a whole number of ${unit}, at least 1.`;
    body[key] = Number(raw);
  }
  return Object.keys(body).length > 0 ? body : 'Pass at least one of --cpu, --memory and --disk.';
}

function sizeText(size: ResizeAnswer['size']): string {
  return `${size.cpu} vCPU / ${size.memoryGb} GB / ${size.diskGb} GB disk`;
}

export async function runSessionsResize(argv: string[]): Promise<number> {
  const own = process.env.KORTIX_SESSION_ID?.trim() || undefined;
  const parsed = parseCommon(argv, RESIZE_HELP);
  if (typeof parsed === 'number') return parsed;
  const { rest, opts, json } = parsed;
  const body = resizeBody(rest);
  if (typeof body === 'string') {
    process.stderr.write(`${status.err(body)}\n\n${RESIZE_HELP}`);
    return 2;
  }
  const sessionId = rest.filter((a) => !a.startsWith('-'))[0] ?? own;
  if (!sessionId) {
    process.stderr.write(`${status.err('Name the session: kortix sessions resize <session-id> --memory <gb> …')}\n`);
    return 2;
  }
  const located = await locateSessionAnywhere(sessionId, opts, (host) => `kortix sessions resize ${sessionId} --host ${host}`);
  if (!located) return 1;
  const { client, projectId, session } = located.located;

  let answer: ResizeAnswer;
  try {
    answer = await client.post<ResizeAnswer>(`/workspaces/${projectId}/sessions/${session.session_id}/resize`, body);
  } catch (err) {
    return surfaceApiError(err);
  }
  if (json) {
    emitJson(answer);
    return 0;
  }
  const mine = session.session_id === own;
  const short = session.session_id.slice(0, 8);
  const line = answer.restarting
    ? `Restarting ${mine ? "this session's computer" : `the computer of session ${short}`} at ${sizeText(answer.size)}. /workspace is kept.`
    : `${mine ? 'This session' : `Session ${short}`} is set to ${sizeText(answer.size)}. Nothing restarted.`;
  process.stdout.write(`${line}\n`);
  return 0;
}
