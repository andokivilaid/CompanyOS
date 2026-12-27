import { requestAccessFields } from '../iam/request-access';
import { actingPrincipal } from '../iam/actor';
/**
 * The App route gated by a capability (./capabilities): the sign-in token.
 * An App without the capability answers 409 `app_capability_unsupported`.
 *
 *   POST   /projects/:projectId/apps/:appId/token   member_tokens   read
 *   GET    /projects/:projectId/apps/:appId/events/credentials   —   admin
 */
import { createRoute, z } from '@hono/zod-openapi';
import { auth, errors, json } from '../openapi';
import { actorOf } from '../middleware/actor';
import { agentAppAccessDecision, type AppAccessMode } from './access';
import { getRequestOnBehalfOf } from '../middleware/on-behalf-of';
import { projectsApp } from '../projects/surface';
import { appCallerTokenSubject, callerCredentialOf, resolveAppCaller } from './caller-identity';
import { authorizedProject, capabilityRefusal, visibleApp } from './route-access';
import { TOKEN_TTL_SECONDS, mintAppToken } from './tokens';
import { appEventToken, appEventsUrl } from './events';

const AppParams = z.object({ workspaceId: z.string().uuid(), appId: z.string().uuid() });

const MemberToken = z
  .object({
    token: z.string().openapi({ description: 'ES256 JWT the App accepts as the signed-in member.' }),
    expires_at: z.string(),
  })
  .openapi('KortixAppMemberToken');

export function registerAppCapabilityRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post', path: '/{workspaceId}/apps/{appId}/token', tags: ['apps'], summary: 'Mint a sign-in token for an App', ...auth,
      operationId: 'apps.tokens.create',
      'x-kortix-action': 'project.app.read',
      'x-kortix-exposure': 'agent',
      description:
        `Capability \`member_tokens\`. A ${TOKEN_TTL_SECONDS / 60}-minute ES256 JWT from the project issuer ` +
        '(`iss` = `<API origin>/v1/projects/{projectId}`, `aud` = the App id) naming the caller (`sub` = Kortix user id, ' +
        '`email`, `role`, `groups`). The App verifies it with its `auth` values. An agent session gets `kind: "agent"` and ' +
        '`act` (`sub` = its service account, `agent` = its name, `session_id`, `on_behalf_of` = the person who asked). `sub` is the ' +
        "agent's service account, with no role and no groups: the agent is its own principal. My Kortix names its person.",
      request: { params: AppParams },
      responses: { 200: json(MemberToken, 'Token'), ...errors(403, 404, 409) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      const loaded = await authorizedProject(c, projectId, 'read');
      if (loaded instanceof Response) return loaded;
      const app = await visibleApp(projectId, appId, loaded, 'open');
      if (!app) return c.json({ error: 'Not found' }, 404);
      const refusal = capabilityRefusal(c, 'member_tokens', null, app);
      if (refusal) return refusal;
      // An agent names itself, with `act` recording who asked; a person's own
      // credential names the person (./caller-identity.ts).
      const actor = await actorOf(c, app.accountId);
      // A governed agent opens a restricted or private App only with it in its
      // own `apps` grant, as at the App gate (./access.ts): it asks for it otherwise.
      const credential = actor.credential;
      if (
        credential.kind === 'agent_session' &&
        credential.agentPrincipal &&
        credential.agentGrant &&
        !agentAppAccessDecision({
          mode: app.accessMode as AppAccessMode,
          slug: app.slug,
          grant: credential.agentGrant,
          appReadAllowed: true,
          madeByAgent: !!app.createdBy && actingPrincipal(actor).id === app.createdBy,
        })
      ) {
        const ask = requestAccessFields('app', app.slug);
        return c.json(
          {
            error: `Agent ${credential.agentGrant.agent} has no access to the App ${app.slug}. Ask for it: ${ask.ask}`,
            code: 'agent_app_not_granted',
            ...ask,
          },
          403,
        );
      }
      const caller = await resolveAppCaller(app, await callerCredentialOf(actor, getRequestOnBehalfOf(c)));
      const minted = await mintAppToken(app, await appCallerTokenSubject(app.accountId, caller));
      c.header('Cache-Control', 'no-store');
      return c.json({ token: minted.token, expires_at: minted.expiresAt.toISOString() }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get', path: '/{workspaceId}/apps/{appId}/events/credentials', tags: ['apps'], summary: "Read an App's event credentials", ...auth,
      operationId: 'apps.events.credentials.get',
      'x-kortix-action': 'project.app.admin',
      'x-kortix-exposure': 'agent',
      description:
        'The URL and token an App uses to emit events (`KORTIX_APP_EVENTS_URL`, `KORTIX_APP_TOKEN`). Every App machine already ' +
        'has both. Read them to emit from code that runs elsewhere, such as your laptop while you develop the App. Needs project.app.admin.',
      request: { params: AppParams },
      responses: { 200: json(z.object({ url: z.string(), token: z.string() }).openapi('KortixAppEventCredentials'), 'Credentials'), ...errors(403, 404) },
    }),
    async (c) => {
      const { workspaceId: projectId, appId } = c.req.valid('param');
      const loaded = await authorizedProject(c, projectId, 'admin');
      if (loaded instanceof Response) return loaded;
      const app = await visibleApp(projectId, appId, loaded);
      if (!app) return c.json({ error: 'Not found' }, 404);
      c.header('Cache-Control', 'no-store');
      return c.json({ url: appEventsUrl(app), token: appEventToken(app.appId) }, 200);
    },
  );
}
