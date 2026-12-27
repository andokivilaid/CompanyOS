/**
 * Access requests (../lib/grant-requests.ts):
 *
 *   POST /workspaces/:id/grant-requests                       ask for one resource at one level
 *   GET  /workspaces/:id/grant-requests                       the open requests
 *   POST /workspaces/:id/grant-requests/:requestId/decide     allow or deny, as a person who may grant it
 *
 * An agent session, an agent key, My Kortix and a person may ask. Only a
 * person decides, and an allow is the grant route run with their credential.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { isMyKortixAgentName } from '@kortix/shared';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf } from '../../iam/actor';
import { auth, boundedIssues, errors, json } from '../../openapi';
import { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';
import { isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { assertProjectCapability, loadProjectForUser, readableSession, sessionAccessRequestable } from '../lib/access';
import { readAccessManifest } from '../lib/config-volume-head';
import { credentialHeadersOf, grantDeciderOf } from '../lib/http-grant-decider';
import { projectsApp } from '../lib/app';
import {
  GRANT_LEVELS,
  GRANT_RESOURCE_TYPES,
  createGrantRequest,
  decideGrantRequest,
  getGrantRequest,
  grantRequestNames,
  agentListRequestError,
  grantRequestShapeError,
  grantRequestTargetError,
  grantRequestTitle,
  listOpenGrantRequests,
  type GrantLevel,
  type GrantRequestNames,
  type GrantRequestRow,
  type GrantRequester,
  type GrantResourceType,
} from '../lib/grant-requests';
import { notifySessionAccessRequested } from '../lib/notification-recipients';
import { askReviewUrl, surfaceSessionIdOf } from '../lib/session-asks';

/** Postgres text holds no zero byte: the insert would answer 500 (22021). */
const noZeroByte = (text: string) => !text.includes('\u0000');
const ZERO_BYTE = 'must not contain a zero byte';

const CreateBody = z.object({
  resource_type: z.enum(GRANT_RESOURCE_TYPES),
  resource_id: z.string().trim().min(1).max(512).refine(noZeroByte, ZERO_BYTE),
  level: z.enum(GRANT_LEVELS).default('use'),
  reason: z.string().trim().max(1000).refine(noZeroByte, ZERO_BYTE).optional(),
});

const RequestView = z.object({
  request_id: z.string(),
  ask_id: z.string().nullable(),
  /** Its Review link, to pass to whoever decides. */
  review_url: z.string(),
  requester_type: z.enum(['agent', 'user']),
  agent_name: z.string().nullable(),
  requester_user_id: z.string().nullable(),
  requester_name: z.string().nullable().openapi({ description: 'The person who asks, for a person who may decide the request; else null.' }),
  session_id: z.string().nullable(),
  resource_type: z.string(),
  resource_id: z.string(),
  resource_name: z.string().nullable().openapi({ description: 'The title of a session asked for, for a person who may decide the request; else null.' }),
  level: z.string(),
  reason: z.string().nullable(),
  title: z.string(),
  status: z.enum(['open', 'allowed', 'denied']),
  asked_at: z.string(),
  expires_at: z.string(),
}).openapi('GrantRequest');

/** `names` only for a person who may decide `row` (`grantRequestNames`). */
function serializeGrantRequest(row: GrantRequestRow, names?: GrantRequestNames) {
  return {
    request_id: row.id,
    ask_id: row.sessionId ? `grant:${row.id}` : null,
    // Review lists a session's request as that session's ask, any other one as `request:<id>`.
    review_url: askReviewUrl(row.projectId, `${row.sessionId ? 'grant' : 'request'}:${row.id}`),
    requester_type: row.requesterType as 'agent' | 'user',
    agent_name: row.agentName,
    requester_user_id: row.requesterUserId,
    requester_name: names?.requester ?? null,
    session_id: row.sessionId,
    resource_type: row.resourceType,
    resource_id: row.resourceId,
    resource_name: names?.resource ?? null,
    level: row.level,
    reason: row.reason,
    title: grantRequestTitle(row, names),
    status: (row.decision === 'allow' ? 'allowed' : row.decision === 'deny' ? 'denied' : 'open') as 'open' | 'allowed' | 'denied',
    asked_at: isoTimestamp(row.askedAt),
    expires_at: isoTimestamp(row.expiresAt),
  };
}

/** A `mode: 'string'` timestamp (Postgres text) as ISO 8601. */
function isoTimestamp(value: string): string {
  const parsed = Date.parse(value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

/** Who is asking: the agent behind a session or key, My Kortix's person, or the person themselves. */
async function requesterOf(c: Context<AppEnv>, accountId: string, userId: string): Promise<GrantRequester> {
  const actor = await actorOf(c, accountId);
  const credential = actor.credential;
  const onBehalfOf = getRequestOnBehalfOf(c);
  if (credential.kind === 'agent_session') {
    const agentName = credential.agentGrant?.agent ?? null;
    const sessionId = credential.serviceAccountKey ? null : credential.sessionId;
    if (agentName && !isMyKortixAgentName(agentName)) {
      return {
        type: 'agent',
        agentName,
        serviceAccountId: credential.serviceAccountId,
        sessionId,
        surfaceSessionId: sessionId ? await surfaceSessionIdOf(sessionId) : null,
        onBehalfOfUserId: onBehalfOf,
      };
    }
  }
  // My Kortix (a session token with no agent identity) asks for its person.
  if (credential.kind === 'pat' || credential.kind === 'agent_session') {
    const { actingTokenBinding } = await import('../../iam/actor');
    const { binding } = await actingTokenBinding(actor);
    const sessionId = binding?.sessionId ?? null;
    if (sessionId) {
      return { type: 'user', userId: onBehalfOf ?? userId, sessionId, surfaceSessionId: await surfaceSessionIdOf(sessionId) };
    }
  }
  return { type: 'user', userId };
}

/** Null when this person may ask for the session; else the refusal. A member without session read gets that 403. */
async function sessionRequestRefusal(c: Context<AppEnv>, loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>, sessionId: string) {
  const binding = callerKortixSessionId(c);
  if (binding !== null) return { status: 400, body: { error: 'A person asks for a session themselves, not through an agent', code: 'grant_request_unsupported' } } as const;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, PROJECT_ACTIONS.PROJECT_SESSION_READ);
  if (await readableSession(loaded, sessionId, binding)) {
    return { status: 400, body: { error: 'You may already open this session', code: 'grant_already_held' } } as const;
  }
  if (await sessionAccessRequestable(loaded, sessionId, binding)) return null;
  return { status: 404, body: { error: `No session "${sessionId}" in this workspace`, code: 'grant_resource_not_found' } } as const;
}

export function registerGrantRequestRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/grant-requests',
      operationId: 'grant_requests.create',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'Ask for access to one resource',
      description:
        'A person or an agent that lacks access asks for it with `resource_type`, `resource_id` and `level` (`use`; `read`, `write` ' +
        'or `manage` for a folder). An agent asks for an `app` (slug), `connector` (slug, or a shared account\'s connection id), ' +
        '`secret` (name), `permission` (workspace action), `skill`, `command`, `extension`, `tool` (name) or `folder` ' +
        '(`<drive id>:<path>`). A person asks for an `app`, a shared account (`connector`, its connection id), a shared `secret`, ' +
        'a `folder`, an `agent` to run, the `role` `manager`, or a `session` they may not read (its id, level `read`). Every refusal a grant can fix carries the exact body as ' +
        '`request_access`. Whoever could grant it decides it (Needs you, Review, `kortix access asks`); an agent\'s session ' +
        'hears the decision. Asking again for the same thing returns the open request. 404 `grant_resource_not_found`: no such resource.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: CreateBody } } },
      },
      responses: { 202: json(RequestView, 'The open request'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const parsed = CreateBody.safeParse(await readJsonObject(c));
      if (!parsed.success) return c.json({ error: 'Invalid body', code: 'invalid_body', ...boundedIssues(parsed.error.issues) }, 400);
      const { resource_type, resource_id, level, reason } = parsed.data;
      const requester = await requesterOf(c, loaded.row.accountId, loaded.userId);
      const shape = grantRequestShapeError(requester.type, resource_type, level, resource_id);
      if (shape) return c.json({ error: shape, code: 'grant_request_unsupported' }, 400);
      if (resource_type === 'session') {
        const refusal = await sessionRequestRefusal(c, loaded, resource_id);
        if (refusal) return c.json(refusal.body, refusal.status);
      }
      const missing = await grantRequestTargetError({ projectId, requesterType: requester.type, resourceType: resource_type, resourceId: resource_id });
      if (missing) return c.json(missing, 404);
      if (requester.type === 'agent') {
        // A request an allow could never grant (an unregistered skill, a permission no agent holds) is refused now.
        const manifest = await readAccessManifest(loaded.row).catch(() => null);
        const invalid = agentListRequestError(manifest, requester.agentName, resource_type as GrantResourceType, resource_id);
        if (invalid) return c.json({ error: invalid, code: 'grant_request_invalid' }, 400);
      }
      const { row, created } = await createGrantRequest({
        accountId: loaded.row.accountId,
        projectId,
        requester,
        resourceType: resource_type as GrantResourceType,
        resourceId: resource_id,
        level: level as GrantLevel,
        reason: reason ?? null,
      });
      // Fire-and-forget: it never throws and never delays or fails the request.
      if (created && resource_type === 'session') void notifySessionAccessRequested(row);
      return c.json(serializeGrantRequest(row), 202);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/grant-requests',
      operationId: 'grant_requests.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['projects'],
      summary: 'List open access requests',
      description: "Open requests: a person sees their own and the ones they may decide; an agent's own token sees only its own agent's requests.",
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: json(z.object({ requests: z.array(RequestView) }), 'Open requests'), ...errors(403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const rows = await listOpenGrantRequests({ projectId, limit: 200 });
      // A session sees its own agent's (or its person's) requests; a person sees their own and the ones they may decide.
      const requester = isProjectSessionPrincipal(c) ? await requesterOf(c, loaded.row.accountId, loaded.userId) : null;
      const mayDecide = grantDeciderOf(c, loaded, projectId);
      const isOwn = (row: GrantRequestRow) => row.requesterType === 'user' && row.requesterUserId === loaded.userId;
      const visible = requester
        ? rows.filter((row) => (requester.type === 'agent' ? row.agentName === requester.agentName : row.requesterType === 'user' && row.requesterUserId === requester.userId))
        : (await Promise.all(rows.map(async (row) => (isOwn(row) || (await mayDecide(row)) ? row : null)))).filter(
            (row): row is GrantRequestRow => row !== null,
          );
      const names = await grantRequestNames(requester ? [] : visible.filter((row) => !isOwn(row)));
      return c.json({ requests: visible.map((row) => serializeGrantRequest(row, names.get(row.id))) }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/grant-requests/{requestId}/decide',
      operationId: 'grant_requests.decide',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'internal',
      tags: ['projects'],
      summary: 'Allow or deny an access request',
      description:
        '`{ decision: "allow" | "deny" }`. Only a person who may grant it decides, allow or deny (403 `grant_decider_not_allowed`). An allow runs the route that grants it with your own ' +
        'credential: when you may not grant it, that refusal is the answer and the request stays open. A change held for ' +
        'config review answers `outcome: "held"`.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), requestId: z.string() }),
        body: { content: { 'application/json': { schema: z.object({ decision: z.enum(['allow', 'deny']) }) } } },
      },
      responses: { 200: json(z.any(), 'Decided'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      if (isProjectSessionPrincipal(c)) {
        return c.json({ error: 'An access request waits for a person.', code: 'ASK_REQUIRES_HUMAN' }, 403);
      }
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const row = await getGrantRequest(projectId, c.req.param('requestId'));
      if (!row) return c.json({ error: 'Not found' }, 404);
      const decision = (await readJsonObject(c)).decision;
      if (decision !== 'allow' && decision !== 'deny') return c.json({ error: "decision must be 'allow' or 'deny'" }, 400);
      const mayDecide = grantDeciderOf(c, loaded, projectId);
      const answer = await decideGrantRequest({ row, decision, decidedBy: loaded.userId, credentialHeaders: credentialHeadersOf(c), mayDecide: () => mayDecide(row) });
      return c.json(answer.body, answer.status as 200 | 403 | 404 | 409);
    },
  );
}
