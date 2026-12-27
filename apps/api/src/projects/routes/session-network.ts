import { createRoute, z } from '@hono/zod-openapi';
import { auth, errors, json } from '../../openapi';
import { isUuid } from '../../shared/validate';
import { workspaceIdParam } from '../../shared/route-params';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { guardSession, sessionAccessDenied } from '../lib/http-session-access';
import { readSessionNetwork } from '../lib/session-network-apply';

// What a session's sandbox may reach (its agent environment's `network` in
// kortix.yaml) and which outbound connections the provider refused. The
// provider enforces the policy outside the sandbox; this only reports it.

const BlockedSchema = z.object({
  host: z.string().nullable(),
  address: z.string().nullable(),
  port: z.number().nullable(),
  protocol: z.string(),
  count: z.number(),
  firstSeen: z.string(),
  lastSeen: z.string(),
});

const SessionNetworkBody = z.object({
  environment: z.string().nullable(),
  mode: z.enum(['open', 'allow', 'deny']),
  allow: z.array(z.string()).nullable(),
  deny: z.array(z.string()).nullable(),
  enforced: z.object({ allowOut: z.array(z.string()), denyOut: z.array(z.string()) }).nullable(),
  blocked: z.array(BlockedSchema).nullable(),
});

const Params = z.object({ workspaceId: z.string(), sessionId: z.string() });

export function registerSessionNetworkRoutes(): void {
  // GET /v1/projects/:projectId/sessions/:sessionId/network
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/network',
      operationId: 'sessions.network.get',
      'x-kortix-action': 'project.session.read',
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: "Show a session's network policy and blocked connections",
      description:
        "The outbound network of the session's sandbox: its agent environment's `network` in kortix.yaml, the policy the sandbox enforces, and the destinations the provider refused (host, address, port, counts; never a path or body).",
      ...auth,
      request: { params: Params },
      responses: { 200: json(SessionNetworkBody, 'Session network'), ...errors(400, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      if (!isUuid(sessionId)) return c.json({ error: 'Invalid session id' }, 400);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SESSION_READ);
      const guard = await guardSession(c, loaded, sessionId, 'read');
      if (!guard.ok) return sessionAccessDenied(c, guard) as never;
      const view = await readSessionNetwork(sessionId);
      if (!view) return c.json({ error: 'Not found' }, 404);
      return c.json(view, 200);
    },
  );
}
