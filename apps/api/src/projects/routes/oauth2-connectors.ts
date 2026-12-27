import { createRoute, z } from '@hono/zod-openapi';
import {
  OAuth2ApplicationInputSchema,
  OAuth2ApplicationViewSchema,
  OAuth2AuthorizationStartInputSchema,
  OAuth2AuthorizationStartResultSchema,
  OAuth2ClientRegistrationInputSchema,
  OAuth2ConnectionStatusSchema,
  OAuth2DeviceAuthorizationStartInputSchema,
  OAuth2DeviceAuthorizationStartResultSchema,
  OAuth2DiscoveryInputSchema,
  OAuth2ResourceDiscoveryInputSchema,
  OAuth2ResourceDiscoverySchema,
} from '@kortix/api-contract';
import { connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { config } from '../../config';
import { ensureDefaultConnection } from '../../connectors/credentials';
import { nativeOAuth2ClientUrls } from '../../connectors/oauth2-callback-url';
import { newBrowserBinding, setBrowserBindingCookie } from '../../connectors/oauth2-browser-binding';
import { connectorSignInLaunchUrl, readConnectorSignInTicket } from '../../connectors/oauth2-sign-in-launch';
import { connectorReturnUri } from '../../connectors/return-uri';
import {
  createAuthorizationCodeSession,
  createDeviceAuthorizationSession,
  discoverConfiguredOAuth2Application,
  discoverConnectionOAuth2Resource,
  loadOAuth2Application,
  oauth2ConnectionStatus,
  pollDeviceAuthorizationSession,
  redactOAuth2Application,
  registerConnectionOAuth2Client,
  saveOAuth2Application,
} from '../../connectors/oauth2-store';
import { PROJECT_ACTIONS } from '../../iam';
import { SecretUndecryptableError } from '../../secrets/undecryptable';
import { db } from '../../shared/db';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { loadMutableConnection } from '../lib/connection-mutation';
import { readJsonObject } from '../../shared/http-body';
import { auth, errors, json, lenientBody } from '../../openapi';
import { OkSchema } from '../lib/app';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { workspaceIdParam } from '../../shared/route-params';

// Bodies are documented with `lenientBody` and parsed by each handler, so a bad
// body still answers its own 400 message, and only after the 404/403 checks.
const ConnectionParams = z.object({ workspaceId: z.string(), connectionId: z.string() });
const body = (schema: z.ZodObject) => ({
  body: { content: { 'application/json': { schema: lenientBody(schema.shape) } } },
});
const ApplicationResponse = z.object({ application: OAuth2ApplicationViewSchema });
/** `POST .../oauth2/device/:sessionId`: one poll of a device authorization. */
const DevicePollSchema = z.object({
  status: z.enum(['pending', 'active', 'expired', 'error']),
  expires_at: z.string().optional(),
  scopes: z.array(z.string()).optional(),
  error_code: z.string().optional(),
});

function clientUrls(requestUrl: string) {
  return nativeOAuth2ClientUrls(requestUrl, config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL);
}

export function registerOauth2ConnectorsRoutes(): void {
  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connectors/{slug}/oauth2/connection',
      operationId: 'connectors.oauth2_connection.create',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: "Get or create a connector's shared OAuth2 connection",
      request: { params: z.object({ workspaceId: z.string(), slug: z.string() }) },
      responses: {
        200: json(z.object({ connection_id: z.string() }), 'The connection id'),
        ...errors(403, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const slug = c.req.param('slug');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    const mayManage = await projectCapabilityAllowed(
      c,
      loaded.userId,
      loaded.row.accountId,
      projectId,
      PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
    );
    if (!mayManage) return c.json({ error: 'Forbidden' }, 403);
    const [connector] = await db
      .select({
        connectorId: connectors.connectorId,
      })
      .from(connectors)
      .where(
        and(
          eq(connectors.accountId, loaded.row.accountId),
          eq(connectors.projectId, projectId),
          eq(connectors.slug, slug),
        ),
      )
      .limit(1);
    if (!connector) return c.json({ error: 'Connector not found' }, 404);
    // No connector-level gate: every connector may hold a shared project account.
    // The connections-manage capability asserted above is the whole check.
    const connectionId = await ensureDefaultConnection({
      projectId,
      connectorId: connector.connectorId,
      createdBy: loaded.userId,
    });
    return c.json({ connection_id: connectionId });
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'put',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/application',
      operationId: 'connections.oauth2.application.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: "Save a connection's OAuth2 application",
      request: { params: ConnectionParams, ...body(OAuth2ApplicationInputSchema) },
      responses: { 200: json(OkSchema, 'Saved'), ...errors(400, 403, 404) },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    const mutable = await loadMutableConnection(c, projectId, connectionId);
    if (!mutable) return c.json({ error: 'Not found' }, 404);
    const parsed = OAuth2ApplicationInputSchema.safeParse(await readJsonObject(c));
    if (!parsed.success) {
      return c.json(
        {
          error: parsed.error.issues[0]?.message ?? 'invalid OAuth2 application',
        },
        400,
      );
    }
    await saveOAuth2Application(mutable.connection, parsed.data, mutable.loaded.userId);
    return c.json({ ok: true as const });
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'get',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/application',
      operationId: 'connections.oauth2.application.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: "Read a connection's OAuth2 application, secrets redacted",
      request: { params: ConnectionParams },
      // 409 SECRET_UNDECRYPTABLE: this server cannot decrypt the stored application.
      responses: { 200: json(ApplicationResponse, 'The application'), ...errors(403, 404, 409) },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    const mutable = await loadMutableConnection(c, projectId, connectionId);
    if (!mutable) return c.json({ error: 'Not found' }, 404);
    const loaded = await loadOAuth2Application(connectionId);
    if (!loaded) return c.json({ error: 'OAuth2 application is not configured' }, 404);
    return c.json({ application: redactOAuth2Application(loaded.application) });
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/discover',
      operationId: 'connections.oauth2.discover',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: 'Read OAuth2 endpoints from a discovery document',
      request: { params: ConnectionParams, ...body(OAuth2DiscoveryInputSchema) },
      responses: {
        200: json(z.object({ metadata: OAuth2ResourceDiscoverySchema.shape.metadata.unwrap() }), 'The endpoints'),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    if (!(await loadMutableConnection(c, projectId, connectionId))) {
      return c.json({ error: 'Not found' }, 404);
    }
    const parsed = OAuth2DiscoveryInputSchema.safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: 'invalid discovery URL' }, 400);
    try {
      return c.json({
        metadata: await discoverConfiguredOAuth2Application(parsed.data.discovery_url),
      });
    } catch (error) {
      rethrowDatabaseError(error);
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  /**
   * MCP authorization discovery: probe the connector's server, follow
   * `WWW-Authenticate resource_metadata` → RFC 9728 → RFC 8414/OIDC, and return
   * the endpoints plus the dynamic-registration endpoint when one exists.
   */
  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/discover-resource',
      operationId: 'connections.oauth2.discover_resource',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: "Discover the authorization server of a connector's resource",
      request: { params: ConnectionParams, ...body(OAuth2ResourceDiscoveryInputSchema) },
      responses: {
        200: json(z.object({ discovery: OAuth2ResourceDiscoverySchema }), 'What the resource advertises'),
        ...errors(400, 403, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      if (!(await loadMutableConnection(c, projectId, connectionId))) {
        return c.json({ error: 'Not found' }, 404);
      }
      const parsed = OAuth2ResourceDiscoveryInputSchema.safeParse(await readJsonObject(c));
      if (!parsed.success) return c.json({ error: 'invalid resource URL' }, 400);
      try {
        return c.json({
          discovery: await discoverConnectionOAuth2Resource({
            connectionId,
            resourceUrl: parsed.data.resource_url,
            // The document `register` would sign in with: the same URLs.
            clientMetadataUrl: clientUrls(c.req.url).clientMetadataUrl,
          }),
        });
      } catch (error) {
        rethrowDatabaseError(error);
        return c.json({ error: (error as Error).message }, 400);
      }
    },
  );

  /** RFC 7591: register Kortix with the authorization server and save the
   * issued client as this connection's OAuth2 application. */
  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/register',
      operationId: 'connections.oauth2.register',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: 'Register Kortix as an OAuth2 client (RFC 7591)',
      request: { params: ConnectionParams, ...body(OAuth2ClientRegistrationInputSchema) },
      responses: { 200: json(ApplicationResponse, 'The registered application'), ...errors(400, 403, 404) },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    const mutable = await loadMutableConnection(c, projectId, connectionId);
    if (!mutable) return c.json({ error: 'Not found' }, 404);
    const parsed = OAuth2ClientRegistrationInputSchema.safeParse(await readJsonObject(c));
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? 'invalid client registration input' },
        400,
      );
    }
    try {
      const application = await registerConnectionOAuth2Client({
        identity: mutable.connection,
        registration: parsed.data,
        ...clientUrls(c.req.url),
        createdBy: mutable.loaded.userId,
      });
      return c.json({ application: redactOAuth2Application(application) });
    } catch (error) {
      rethrowDatabaseError(error);
      // A typed refusal (`code: oauth_client_registration_refused`) keeps its
      // body: the app's error handler answers with the exception's own response.
      if (error instanceof HTTPException && error.res) throw error;
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/authorize',
      operationId: 'connections.oauth2.authorize',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: 'Start an OAuth2 authorization-code flow',
      description:
        'Answers the web app\'s sign-in launch page, not the provider URL. The page runs `oauth2/launch` in the browser that opens it, so the sign-in completes only in that browser.',
      request: { params: ConnectionParams, ...body(OAuth2AuthorizationStartInputSchema) },
      responses: {
        200: json(OAuth2AuthorizationStartResultSchema, 'The URL to send the user to'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    const mutable = await loadMutableConnection(c, projectId, connectionId);
    if (!mutable) return c.json({ error: 'Not found' }, 404);
    const parsed = OAuth2AuthorizationStartInputSchema.safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: 'invalid authorization input' }, 400);
    try {
      const successRedirectUri = connectorReturnUri(parsed.data.success_redirect_uri, projectId);
      const errorRedirectUri = connectorReturnUri(parsed.data.error_redirect_uri, projectId);
      // Refuse a connection with no application now, not on the launch page.
      if (!(await loadOAuth2Application(connectionId))) throw new Error('OAuth2 application is not configured');
      const launch = connectorSignInLaunchUrl({
        projectId,
        connectionId,
        requestedBy: mutable.loaded.userId,
        ...(parsed.data.scopes?.length ? { scopes: parsed.data.scopes } : {}),
        ...(successRedirectUri ? { successRedirectUri } : {}),
        ...(errorRedirectUri ? { errorRedirectUri } : {}),
      });
      return c.json({
        authorization_url: launch.url,
        expires_at: new Date(launch.expiresAt).toISOString(),
      });
    } catch (error) {
      // The application config cannot be decrypted: 409, naming it (http-errors.ts).
      if (error instanceof SecretUndecryptableError) throw error;
      rethrowDatabaseError(error);
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/launch',
      operationId: 'connections.oauth2.launch',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'human',
      summary: 'Launch an OAuth2 authorization-code flow in this browser',
      description:
        'Called by the web app\'s sign-in launch page with the ticket `oauth2/authorize` or a connect link minted. Sets an HttpOnly browser-binding cookie scoped to the OAuth callback and answers the provider URL. The caller must be the person who asked for the sign-in, or a person who may manage the connection.',
      request: {
        params: ConnectionParams,
        body: { content: { 'application/json': { schema: lenientBody({ ticket: z.string().max(8192) }) } } },
      },
      responses: {
        200: json(OAuth2AuthorizationStartResultSchema, 'The provider URL to send this browser to'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    const raw = (await readJsonObject(c)).ticket;
    const ticket = typeof raw === 'string' ? readConnectorSignInTicket(raw, { projectId, connectionId }) : null;
    if (!ticket) return c.json({ error: 'This sign-in link expired. Start the sign-in again.' }, 400);
    // The person who asked launches with the authority they asked with; the
    // callback re-checks they still reach the connection. Anyone else must be
    // able to manage it, and then signs in as themselves.
    if (loaded.userId !== ticket.requestedBy && !(await loadMutableConnection(c, projectId, connectionId))) {
      return c.json({ error: 'This sign-in was started by another person. Sign in to Kortix as that person.' }, 403);
    }
    try {
      const browserBinding = newBrowserBinding();
      const { callbackUrl } = clientUrls(c.req.url);
      const started = await createAuthorizationCodeSession({
        connectionId,
        browserBinding,
        initiatedBy: loaded.userId,
        callbackUrl,
        ...(ticket.scopes ? { scopes: ticket.scopes } : {}),
        ...(ticket.successRedirectUri ? { successRedirectUri: ticket.successRedirectUri } : {}),
        ...(ticket.errorRedirectUri ? { errorRedirectUri: ticket.errorRedirectUri } : {}),
      });
      setBrowserBindingCookie(c, { stateHash: started.stateHash, browserBinding, callbackUrl });
      return c.json({
        authorization_url: started.authorizationUrl,
        expires_at: new Date(started.expiresAt).toISOString(),
      });
    } catch (error) {
      if (error instanceof SecretUndecryptableError) throw error;
      rethrowDatabaseError(error);
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/device',
      operationId: 'connections.oauth2.device.start',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: 'Start an OAuth2 device authorization',
      request: { params: ConnectionParams, ...body(OAuth2DeviceAuthorizationStartInputSchema) },
      responses: {
        200: json(OAuth2DeviceAuthorizationStartResultSchema, 'The code to show the user'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    const mutable = await loadMutableConnection(c, projectId, connectionId);
    if (!mutable) return c.json({ error: 'Not found' }, 404);
    const parsed = OAuth2DeviceAuthorizationStartInputSchema.safeParse(await readJsonObject(c));
    if (!parsed.success) return c.json({ error: 'invalid device authorization input' }, 400);
    try {
      const started = await createDeviceAuthorizationSession({
        connectionId,
        initiatedBy: mutable.loaded.userId,
        scopes: parsed.data.scopes,
      });
      return c.json({
        session_id: started.sessionId,
        user_code: started.userCode,
        verification_uri: started.verificationUri,
        ...(started.verificationUriComplete
          ? { verification_uri_complete: started.verificationUriComplete }
          : {}),
        expires_at: new Date(started.expiresAt).toISOString(),
        interval_seconds: started.intervalSeconds,
      });
    } catch (error) {
      // The application config cannot be decrypted: 409, naming it (http-errors.ts).
      if (error instanceof SecretUndecryptableError) throw error;
      rethrowDatabaseError(error);
      return c.json({ error: (error as Error).message }, 400);
    }
  });

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'post',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/device/{sessionId}',
      operationId: 'connections.oauth2.device.poll',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: 'Poll an OAuth2 device authorization',
      request: { params: ConnectionParams.extend({ sessionId: z.string() }) },
      responses: { 200: json(DevicePollSchema, 'The poll result'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const connectionId = c.req.param('connectionId');
      const mutable = await loadMutableConnection(c, projectId, connectionId);
      if (!mutable) return c.json({ error: 'Not found' }, 404);
      try {
        return c.json(
          await pollDeviceAuthorizationSession({
            connectionId,
            sessionId: c.req.param('sessionId'),
            initiatedBy: mutable.loaded.userId,
          }),
        );
      } catch (error) {
        // The application config cannot be decrypted: 409, naming it (http-errors.ts).
        if (error instanceof SecretUndecryptableError) throw error;
        rethrowDatabaseError(error);
        return c.json({ error: (error as Error).message }, 400);
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      tags: ['connectors'],
      ...auth,
      method: 'get',
      path: '/{workspaceId}/connections/{connectionId}/oauth2/status',
      operationId: 'connections.oauth2.status.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE,
      'x-kortix-exposure': 'agent',
      summary: "Read a connection's OAuth2 token status",
      request: { params: ConnectionParams },
      responses: { 200: json(OAuth2ConnectionStatusSchema, 'The token status'), ...errors(403, 404) },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const connectionId = c.req.param('connectionId');
    if (!(await loadMutableConnection(c, projectId, connectionId))) {
      return c.json({ error: 'Not found' }, 404);
    }
    return c.json(await oauth2ConnectionStatus(connectionId));
  });
}
