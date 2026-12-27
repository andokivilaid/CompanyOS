import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * What can be asked for. An agent asks for an App, a connector (its slug, or
 * a shared account's connection id), a secret, a workspace permission, a
 * skill, a command, an extension, a tool or a folder. A person asks for an
 * App, a shared account, a shared secret, a folder, an agent to run, the
 * workspace role `manager`, or a session they may not read.
 */
export type GrantResourceType =
  | 'app'
  | 'connector'
  | 'secret'
  | 'permission'
  | 'folder'
  | 'agent'
  | 'skill'
  | 'command'
  | 'extension'
  | 'tool'
  | 'role'
  | 'session';

/** `use` for everything but a folder (`read`, `write` or `manage`) and a session (`read`). */
export type GrantLevel = 'use' | 'read' | 'write' | 'manage';

/**
 * One request for access: a person or an agent that lacks a resource asks
 * for it, and whoever could grant it directly decides. An agent's request is
 * also an ask (`ask_id`, `grant:<id>`) in Review and on its session.
 */
export interface GrantRequest {
  request_id: string;
  /** `grant:<id>` for a request a session made; null for a person's own request. */
  ask_id: string | null;
  /** Its page in Review, to pass to whoever decides. It grants nothing. Absent from an older API. */
  review_url?: string;
  requester_type: 'agent' | 'user';
  agent_name: string | null;
  /** The person who asked for themselves, or who prompted the agent (a record only). */
  requester_user_id: string | null;
  /** The person who asks, by name. Null unless the caller may decide the request; absent from an older server. */
  requester_name?: string | null;
  session_id: string | null;
  resource_type: GrantResourceType;
  /** The App slug, connector slug, secret name, workspace action, `<drive id>:<path>`, agent name, or session id. */
  resource_id: string;
  /** The title of a session asked for. Null unless the caller may decide the request; absent from an older server. */
  resource_name?: string | null;
  level: GrantLevel;
  reason: string | null;
  title: string;
  status: 'open' | 'allowed' | 'denied';
  asked_at: string;
  expires_at: string;
}

/** The request a refusal names: pass it to `requestAccess` as is. */
export interface RequestAccessInput {
  resourceType: GrantResourceType;
  resourceId: string;
  level: GrantLevel;
}

/**
 * The ask a refused call carries (`request_access` on every 403 a grant can
 * fix, and on the 404 of a session a member may not read), or null when no grant fixes it: a people-only action, a ceiling, or
 * any other error. A host shows "Request access" only when this is not null.
 */
export function requestAccessOf(error: unknown): RequestAccessInput | null {
  if (!error || typeof error !== 'object') return null;
  const holder = error as { details?: unknown; data?: unknown; request_access?: unknown };
  for (const source of [holder.request_access, fieldOf(holder.details), fieldOf(holder.data)]) {
    if (!source || typeof source !== 'object') continue;
    const ask = source as { resource_type?: unknown; resource_id?: unknown; level?: unknown };
    if (typeof ask.resource_type === 'string' && typeof ask.resource_id === 'string') {
      return {
        resourceType: ask.resource_type as GrantResourceType,
        resourceId: ask.resource_id,
        level: (typeof ask.level === 'string' ? ask.level : 'use') as GrantLevel,
      };
    }
  }
  return null;
}

function fieldOf(body: unknown): unknown {
  return body && typeof body === 'object' ? (body as { request_access?: unknown }).request_access : undefined;
}

export interface GrantRequestDecision {
  ok: boolean;
  request_id: string;
  decision: 'allow' | 'deny';
  /** `granted`: in effect now. `held`: the config change waits for review. Null for a deny. */
  outcome: 'granted' | 'held' | null;
  delivery: string;
}

/**
 * Ask for access to one resource, as the caller (a person, or the agent whose
 * session token this is). Returns the open request; asking again for the same
 * thing returns the same one.
 */
export async function requestAccess(
  workspaceId: string,
  input: { resourceType: GrantResourceType; resourceId: string; level?: GrantLevel; reason?: string },
): Promise<GrantRequest> {
  return unwrap(
    await backendApi.post<GrantRequest>(`/workspaces/${workspaceId}/grant-requests`, {
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      level: input.level ?? 'use',
      ...(input.reason ? { reason: input.reason } : {}),
    }),
  );
}

/** The open requests of a workspace. An agent's own token sees only its own agent's. */
export async function listGrantRequests(workspaceId: string): Promise<{ requests: GrantRequest[] }> {
  return unwrap(await backendApi.get<{ requests: GrantRequest[] }>(`/workspaces/${workspaceId}/grant-requests`));
}

/**
 * Allow or deny a request, as a person. An allow grants it with your own
 * authority: when you may not grant it, this throws that refusal and the
 * request stays open for someone who may.
 */
export async function decideGrantRequest(
  workspaceId: string,
  requestId: string,
  decision: 'allow' | 'deny',
): Promise<GrantRequestDecision> {
  return unwrap(
    await backendApi.post<GrantRequestDecision>(`/workspaces/${workspaceId}/grant-requests/${encodeURIComponent(requestId)}/decide`, { decision }),
  );
}
