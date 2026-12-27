// `kortix access ask | asks | decide` — ask for access to one resource, and
// decide such requests. An agent runs `ask` with its session token when Kortix
// refuses it something; a person who could grant it decides.

import type { ApiClient } from '../api/client.ts';
import { emitJson } from '../command-helpers.ts';
import { C, pad, status } from '../style.ts';

// An agent: app, connector, secret, permission, skill, command, extension, tool, folder.
// A person: app, connector (a shared account's id), secret, folder, agent, role, session.
const RESOURCE_TYPES = ['app', 'connector', 'secret', 'permission', 'skill', 'command', 'extension', 'tool', 'folder', 'agent', 'role', 'session'] as const;
const LEVELS = ['use', 'read', 'write', 'manage'] as const;

interface GrantRequest {
  request_id: string;
  ask_id: string | null;
  /** Absent from an API older than the CLI. */
  review_url?: string;
  requester_type: 'agent' | 'user';
  agent_name: string | null;
  resource_type: string;
  resource_id: string;
  level: string;
  reason: string | null;
  title: string;
  status: string;
}

function fail(message: string): number {
  process.stderr.write(`${status.err(message)}\n`);
  return 2;
}

/** `kortix access ask <type> <id> [--level L] [--reason "…"]` */
export async function accessAsk(client: ApiClient, base: string, positional: string[], level: string | undefined, reason: string | undefined, json: boolean): Promise<number> {
  const [type, id] = positional;
  if (!type || !id) return fail(`usage: kortix access ask <${RESOURCE_TYPES.join('|')}> <id> [--level <${LEVELS.join('|')}>] [--reason "…"]`);
  if (!(RESOURCE_TYPES as readonly string[]).includes(type)) return fail(`unknown resource type "${type}" (${RESOURCE_TYPES.join(', ')})`);
  if (level && !(LEVELS as readonly string[]).includes(level)) return fail(`unknown level "${level}" (${LEVELS.join(', ')})`);
  const request = await client.post<GrantRequest>(`${base}/grant-requests`, {
    resource_type: type,
    resource_id: id,
    level: level ?? (type === 'folder' || type === 'session' ? 'read' : 'use'),
    ...(reason ? { reason } : {}),
  });
  if (json) {
    emitJson(request);
    return 0;
  }
  process.stdout.write(`${status.ok(`Asked: ${request.title}`)}\n`);
  process.stdout.write(`  ${C.dim}request ${request.request_id}. A person who may grant it decides; you hear the decision in this session.${C.reset}\n`);
  if (request.review_url) process.stdout.write(`  ${C.dim}Review link for the person who decides: ${request.review_url}${C.reset}\n`);
  return 0;
}

/** `kortix access asks [--json]` */
export async function accessAsks(client: ApiClient, base: string, json: boolean): Promise<number> {
  const { requests } = await client.get<{ requests: GrantRequest[] }>(`${base}/grant-requests`);
  if (json) {
    emitJson({ requests });
    return 0;
  }
  if (requests.length === 0) {
    process.stdout.write(`  ${C.dim}No open access requests.${C.reset}\n`);
    return 0;
  }
  const w = Math.max(...requests.map((r) => r.title.length), 7);
  process.stdout.write(`\n  ${C.dim}${pad('REQUEST', w)}   ID${C.reset}\n`);
  for (const r of requests) process.stdout.write(`  ${pad(r.title, w)}   ${C.faded}${r.request_id}${C.reset}\n`);
  process.stdout.write('\n');
  return 0;
}

/** `kortix access decide <request-id> allow|deny` */
export async function accessDecide(client: ApiClient, base: string, positional: string[], json: boolean): Promise<number> {
  const [id, decision] = positional;
  if (!id || (decision !== 'allow' && decision !== 'deny')) return fail('usage: kortix access decide <request-id> allow|deny');
  const result = await client.post<{ decision: string; outcome: string | null }>(`${base}/grant-requests/${encodeURIComponent(id)}/decide`, { decision });
  if (json) {
    emitJson(result);
    return 0;
  }
  const what = decision === 'deny' ? 'Denied.' : result.outcome === 'held' ? 'Allowed; the config change waits for review.' : 'Allowed: granted now.';
  process.stdout.write(`${status.ok(what)}\n`);
  return 0;
}
