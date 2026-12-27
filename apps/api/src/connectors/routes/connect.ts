/** Easy-connect routes: start and finalize an authorization, session connect requests. */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { auth, errors, json, lenientBody } from '../../openapi';
import { type ConnectorConnectOwner, parseConnectorConnectOwner } from '../../projects/lib/connection-access';
import { reconcileEventSubscriptionsFromCatalog } from '../../projects/surface';
import type { ConnectorRouterDeps } from '../router';
import { OkSchema, OpaqueSchema, ProjectSlugParam, featureNotSupportedResponse } from './shared';
import { captureConnectorEvent } from '../analytics';
import { connectorReturnUris } from '../return-uri';
import { workspaceIdParam } from '../../shared/route-params';

export function registerConnectRoutes(app: OpenAPIHono, deps: ConnectorRouterDeps): void {
  // ── Easy-connect authorization (admin) ───────────────────────────────────
  app.openapi(
    createRoute({
      method: 'post',
      path: '/projects/{workspaceId}/connectors/{slug}/connect',
      operationId: 'connectors.connect.start',
      'x-kortix-action': 'project.connector.connections.manage',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: 'Start an easy-connect authorization',
      ...auth,
      request: { params: ProjectSlugParam, body: { required: false, content: { 'application/json': { schema: lenientBody({
          owner: z.enum(['me', 'project']).optional().openapi({ description: 'Whose account is connected: me or project.' }),
          success_redirect_uri: z.string().optional().openapi({ description: 'Where to send the browser after success.' }),
          error_redirect_uri: z.string().optional().openapi({ description: 'Where to send the browser after failure.' }),
          session_id: z.string().optional().openapi({ description: 'The session whose chat asked for this sign-in: its agent is told when the account lands. Ignored for a session the caller cannot open.' }),
        }) } } } },
      responses: {
        200: json(OpaqueSchema, 'Connect token / overlay info'),
        ...errors(400, 403, 404, 501),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const slug = c.req.param('slug');
      // Native clients pass app deep-link redirect URIs so the in-app browser
      // auto-dismisses back to the app instead of landing on a web page. Every
      // provider (Kortix's own OAuth, Composio) gets only a checked return page.
      let rawBody: Record<string, unknown> | null = null;
      try {
        rawBody = await c.req.json();
      } catch {
        /* no body */
      }
      const owner = parseConnectorConnectOwner(rawBody?.owner);
      if (!owner) return c.json({ error: 'owner must be "me" or "project"' }, 400);
      const caller = await authorizeConnectOwner(c, deps, projectId, owner);
      if (!caller) return c.json({ error: 'forbidden' }, 403);
      const redirects = connectorReturnUris(rawBody, projectId);
      const connect = deps.connectorConnect;
      if (!connect) return featureNotSupportedResponse(c, 'connector_connect');
      // Set by the auth middleware from a scoped session token, so this is
      // populated exactly when the agent in a sandbox made the call. A person
      // who clicks a connect card in a chat names that session in the body: it
      // counts only when they can open it. Connect in project settings has no
      // session waiting on the answer.
      const requestingSessionId =
        (c.get('sessionId') as string | undefined) ??
        (await sessionOfConnectCard(c, deps, projectId, rawBody?.session_id));
      const result = await connect(
        projectId,
        slug,
        caller.userId,
        redirects,
        requestingSessionId,
        owner,
      );
      if (!result) return c.json({ error: 'not a supported connect connector' }, 404);
      return c.json(result);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/projects/{workspaceId}/connectors/{slug}/connect/finalize',
      operationId: 'connectors.connect.finalize',
      'x-kortix-action': 'project.connector.connections.manage',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: 'Finalize an easy-connect authorization',
      ...auth,
      request: {
        params: ProjectSlugParam,
        body: { required: false, content: { 'application/json': { schema: z.object({ connection_id: z.string().uuid().optional(), request_id: z.string().min(1).optional() }) } } },
      },
      responses: {
        200: json(OpaqueSchema, 'Connection finalized'),
        ...errors(403, 404, 501),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const slug = c.req.param('slug');
      let selector: { connectionId?: string; requestId?: string } | undefined;
      let rawOwner: unknown;
      try {
        const body = await c.req.json();
        if (body?.connection_id || body?.request_id) selector = { connectionId: body.connection_id, requestId: body.request_id };
        rawOwner = body?.owner;
      } catch { /* no body */ }
      const owner = parseConnectorConnectOwner(rawOwner);
      if (!owner) return c.json({ error: 'owner must be "me" or "project"' }, 400);
      // The START route's gate, per owner: finalize is what persists
      // `connected_account_id`, so sibling routes on one resource must agree
      // about who may act (CWE-862). A `me` finalize only ever selects the
      // caller's own member row (`connectorFinalize`).
      const admin = await authorizeConnectOwner(c, deps, projectId, owner);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const finalize = deps.connectorFinalize;
      if (!finalize) return featureNotSupportedResponse(c, 'connector_finalize');
      const result = await finalize(projectId, slug, admin.userId, selector, owner);
      if (!result) return c.json({ error: 'not a supported connect connector' }, 404);
      if ((result as { connected?: boolean }).connected) {
        captureConnectorEvent(c, {
          workspaceId: projectId,
          accountId: admin.accountId,
          userId: admin.userId,
          event: 'connector_connected',
          slug,
          provider: (result as { provider?: string }).provider ?? null,
          properties: { method: 'oauth', owner },
        });
      }
      // A new shared account may activate pending event triggers.
      await reconcileEventSubscriptionsFromCatalog(projectId, admin.accountId);
      return c.json({ ...result, signInId: undefined });
    },
  );

  // ── Connect requests this session is waiting on ──────────────────────────
  //
  // The agent mints a connect link mid-turn and stops. The web session reads
  // this to swap that raw URL for a real Connect button, which runs the same
  // popup + finalize flow project settings already uses. Provider-neutral: the
  // rows are keyed on the requesting session, not on who issued the link.
  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/sessions/{sessionId}/connect-requests',
      operationId: 'connectors.connect_requests.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: 'Connectors this session asked a human to authorize',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string().min(1) }),
      },
      responses: {
        200: json(OpaqueSchema, 'Pending connect requests'),
        ...errors(403, 404, 501),
      },
    }),
    async (c: any) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      // The person in the session reads what it waits on: their own private
      // sign-ins and the shared ones. A plain member needs nothing more than
      // the session itself; connector administration never gated this.
      const reader = deps.resolveAccountHolder
        ? await deps.resolveAccountHolder(c, projectId)
        : await deps.resolveAdmin(c, projectId);
      if (!reader) return c.json({ error: 'forbidden' }, 403);
      if (!deps.listSessionConnectRequests) {
        return featureNotSupportedResponse(c, 'session_connect_requests');
      }
      if (deps.sessionVisibleTo && !(await deps.sessionVisibleTo(c, projectId, sessionId))) {
        return c.json({ connectors: [] });
      }
      return c.json({ connectors: await deps.listSessionConnectRequests(projectId, sessionId, reader.userId) });
    },
  );
}

/** The session a connect card was clicked in, or null for one the caller cannot open. */
async function sessionOfConnectCard(
  c: Context,
  deps: ConnectorRouterDeps,
  projectId: string,
  sessionId: unknown,
): Promise<string | null> {
  if (typeof sessionId !== 'string' || !sessionId || !deps.sessionVisibleTo) return null;
  return (await deps.sessionVisibleTo(c, projectId, sessionId)) ? sessionId : null;
}

/**
 * Who may start or finish an authorization for `owner`:
 *
 *   `me`      the caller's own private account: any person who may use the
 *             workspace (`resolveAccountHolder`). The start creates or reuses
 *             a member row owned by the caller; the finalize selects only that.
 *   `project` the account shared with the whole workspace: connector
 *             administration (`project.connector.write`) AND
 *             `project.connector.connections.manage`, for a person and for an
 *             agent session acting for one alike (the role ∩ the agent grant).
 *
 * Starting returns a sign-in URL; the person still signs in. Null → 403.
 */
async function authorizeConnectOwner(
  c: Context,
  deps: ConnectorRouterDeps,
  projectId: string,
  owner: ConnectorConnectOwner,
): Promise<{ accountId: string; userId: string } | null> {
  if (owner === 'me') {
    return deps.resolveAccountHolder
      ? deps.resolveAccountHolder(c, projectId)
      : deps.resolveAdmin(c, projectId);
  }
  const admin = await deps.resolveAdmin(c, projectId);
  if (!admin) return null;
  if (deps.resolveConnectionsManager && !(await deps.resolveConnectionsManager(c, projectId))) return null;
  return admin;
}
