/**
 * `kortix sessions network [<session-id>]`: what a session's sandbox may reach
 * (its agent environment's `network` in kortix.yaml) and the outbound
 * connections the sandbox provider refused
 * (`GET /workspaces/:id/sessions/:sessionId/network`). Inside a session it
 * defaults to that session (KORTIX_SESSION_ID).
 */
import { emitJson, locateSessionAnywhere, surfaceApiError } from '../command-helpers.ts';
import { C, help, pad, status } from '../style.ts';
import { terminalSafe } from '../token-denial.ts';
import { parseCommon } from './sessions-lifecycle.ts';

const NETWORK_HELP = help`Usage: kortix sessions network [<session-id>] [options]

What a session's sandbox may reach, and what it was refused. The policy is the
\`network\` of the agent's environment in kortix.yaml (\`environments.<name>.network\`),
enforced outside the sandbox. Kortix's own hosts are always reachable.

  MODE     open: the whole internet. allow: only the listed destinations.
           deny: the internet except the listed IPv4 ranges.
  BLOCKED  each refused destination with its port, protocol, count and the
           last time. Never a URL path, header or body.

Inside a session the session id defaults to this session.

To reach a blocked host, add it to \`environments.<name>.network.allow\` and
merge the change request.

Options:
  --workspace <id>  Operate on this workspace id (default: linked).
  --host <name>     Operate against a non-default Kortix host.
  --json            The API's answer, verbatim.
  -h, --help        Show this help.
`;

interface BlockedConnection {
  host: string | null;
  address: string | null;
  port: number | null;
  protocol: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

interface SessionNetwork {
  environment: string | null;
  mode: 'open' | 'allow' | 'deny';
  allow: string[] | null;
  deny: string[] | null;
  enforced: { allowOut: string[]; denyOut: string[] } | null;
  blocked: BlockedConnection[] | null;
}

export async function runSessionsNetwork(argv: string[]): Promise<number> {
  // Inside a session the bare command reads this session: the system prompt tells the agent to
  // run it so. parseCommon prints the usage for an empty argv, so the id goes in first.
  const own = process.env.KORTIX_SESSION_ID;
  const parsed = parseCommon(argv.length === 0 && own ? [own] : argv, NETWORK_HELP);
  if (typeof parsed === 'number') return parsed;
  const { rest, opts, json } = parsed;
  const sessionId = rest.filter((a) => !a.startsWith('-'))[0] ?? process.env.KORTIX_SESSION_ID;
  if (!sessionId) {
    process.stderr.write(`${status.err('Pass a session id.')}\n\n${NETWORK_HELP}`);
    return 2;
  }
  const located = await locateSessionAnywhere(sessionId, opts, (host) => `kortix sessions network ${sessionId} --host ${host}`);
  if (!located) return 1;
  const { client, projectId, session } = located.located;

  let view: SessionNetwork;
  try {
    view = await client.get<SessionNetwork>(`/workspaces/${projectId}/sessions/${session.session_id}/network`);
  } catch (err) {
    return surfaceApiError(err);
  }
  if (json) {
    emitJson(view);
    return 0;
  }

  const environment = view.environment ? terminalSafe(view.environment) : 'none (the Kortix image)';
  const scope =
    view.mode === 'allow'
      ? view.allow && view.allow.length > 0
        ? `only ${view.allow.map(terminalSafe).join(', ')}`
        : 'no internet'
      : view.mode === 'deny'
        ? `the internet except ${(view.deny ?? []).map(terminalSafe).join(', ')}`
        : 'the whole internet';
  const out = ['', `  ${C.bold}ENVIRONMENT${C.reset}  ${environment}`, `  ${C.bold}MODE${C.reset}         ${view.mode}: ${scope}`];
  if (view.mode !== 'open') out.push(`  ${C.dim}Kortix itself stays reachable: the CLI, models, git and secrets.${C.reset}`);
  out.push('');
  if (view.blocked === null) {
    out.push(`  ${C.dim}The sandbox provider does not report blocked connections for this session.${C.reset}`);
  } else if (view.blocked.length === 0) {
    out.push(`  ${C.dim}No blocked connections.${C.reset}`);
  } else {
    out.push(`  ${C.bold}${pad('BLOCKED', 44)} ${pad('PORT', 6)} ${pad('PROTO', 6)} ${pad('COUNT', 6)} LAST${C.reset}`);
    for (const b of view.blocked) {
      const target = terminalSafe(b.host ?? b.address ?? 'unknown');
      out.push(`  ${pad(target, 44)} ${pad(String(b.port ?? '-'), 6)} ${pad(b.protocol, 6)} ${pad(String(b.count), 6)} ${terminalSafe(b.lastSeen)}`);
    }
    out.push('', `  ${C.dim}To reach a blocked host, add it to environments.${view.environment ?? '<name>'}.network.allow and merge the change request.${C.reset}`);
  }
  process.stdout.write(`${out.join('\n')}\n\n`);
  return 0;
}
