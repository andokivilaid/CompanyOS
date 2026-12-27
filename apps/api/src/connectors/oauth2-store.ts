import { browserBoundVerifier, browserBindingMatches, unboundVerifier } from './oauth2-browser-binding';
import { connectorSignInLaunchUrl } from './oauth2-sign-in-launch';
import { assertGitHostingConnectionsUnreferenced } from '../shared/git-hosting-dependency';
import { createHash } from 'node:crypto';
import { kortixAgentServiceForUrl } from './kortix-agent/host';
import type {
  OAuth2ApplicationInput,
  OAuth2ClientRegistrationInput,
  OAuth2ResourceDiscovery,
} from '@kortix/api-contract';
import {
  connectorConnections,
  connectors,
  connectionCredentials,
  connectionOAuthApplications,
  connectionOAuthSessions,
} from '@kortix/db';
import { and, asc, eq, gt, gte, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { connectionRowIsReachable } from '../projects/lib/connection-access';
import { decryptNamedProjectSecret, decryptProjectSecret, encryptProjectSecret } from '../projects/secrets';
import { SecretUndecryptableError } from '../secrets/undecryptable';
import { afterDbCommit, db, withDbTransaction } from '../shared/db';
import { isUniqueViolation } from '../shared/postgres-errors';
import { isUuid } from '../shared/validate';
import { config } from '../config';
import { logger } from '../lib/logger';
import { ConnectionRevokedError, connectionIsEffectiveProjectDefault, upsertConnectionCredential } from './credentials';
import { failConnection, revokeConnections } from './connection-status';
import { clientMetadataDocumentApplication, dynamicClientApplication } from './oauth2-client-application';
import {
  nativeOAuth2CallbackResponse,
  nativeOAuth2CallbackUrl,
  nativeOAuth2ClientUrls,
  type SignInConnector,
} from './oauth2-callback-url';
import { readRequestingSessionId } from './connect-request';
import {
  createStoredDelegatedCredential,
  parseDelegatedCredential,
} from './oauth2-delegated';
import {
  type OAuth2LifecycleRuntime,
  OAuth2TokenRequestError,
  buildOAuth2AuthorizationRequest,
  discoverOAuth2Metadata,
  exchangeOAuth2AuthorizationCode,
  pollOAuth2DeviceAuthorization,
  revokeOAuth2Token,
  startOAuth2DeviceAuthorization,
} from './oauth2-lifecycle';
import { validateAuthorizationIssuer } from './oauth2-issuer';
import { oauthCompletionRematerializeInput } from './oauth2-rematerialize';
import { kortixClientApplication, kortixClientHasOneGrantPerAccount, kortixClientIdentity, mcpAppForUrl } from './mcp-apps';
import { CONNECTED_AS_KEY, connectedAsOf, relabelToIdentity } from './connection-identity';
import { safeEgressFetch } from '../shared/ssrf-guard';
import {
  type ProtectedResourceProvider,
  discoverProtectedResourceOAuth2,
  mcpSignInCheck,
} from './oauth2-resource-discovery';

export interface ConnectionIdentity {
  accountId: string;
  projectId: string;
  connectorId: string;
  connectionId: string;
}

async function authorizationCanCompleteOAuth(
  connectionId: string,
  initiatedBy: string,
): Promise<boolean> {
  const [authorization] = await db
    .select({
      ownerType: connectorConnections.ownerType,
      ownerId: connectorConnections.ownerId,
      metadata: connectorConnections.metadata,
      providerType: connectors.providerType,
      connectorConfig: connectors.config,
    })
    .from(connectorConnections)
    .innerJoin(
      connectors,
      and(
        eq(connectors.connectorId, connectorConnections.connectorId),
        eq(connectors.accountId, connectorConnections.accountId),
        eq(connectors.projectId, connectorConnections.projectId),
      ),
    )
    .where(eq(connectorConnections.connectionId, connectionId))
    .limit(1);
  if (!authorization) return false;
  // OAuth completion runs as the human who started the flow, never as a
  // service account or an agent principal. Completing an authorization manages
  // the account (the initiate route already required the manage capability for
  // a shared one), so its audience does not apply: 'open'.
  return connectionRowIsReachable(
    authorization,
    { userId: initiatedBy, isServiceAccount: false, agentPrincipal: null },
    'open',
  );
}

/**
 * Re-fetch the connector catalog now that this connection HAS a credential.
 * Fire-and-forget: the OAuth flow has already succeeded, and a catalog refetch
 * that fails must not turn a completed authorization into an error. The row's
 * own `status` still records whatever the refetch found.
 */
async function rematerializeAfterOAuthCompletion(connectionId: string): Promise<void> {
  try {
    const [row] = await db
      .select({
        accountId: connectorConnections.accountId,
        projectId: connectorConnections.projectId,
        connectorId: connectorConnections.connectorId,
        ownerType: connectorConnections.ownerType,
        isDefault: connectorConnections.isDefault,
        providerType: connectors.providerType,
      })
      .from(connectorConnections)
      .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
      .where(eq(connectorConnections.connectionId, connectionId))
      .limit(1);
    if (!row) return;
    // A sign-in on a Composio connector is a move to Kortix: switch it now.
    if (row.providerType === 'composio') {
      const { finishMarkedMove } = await import('./connector-move');
      await finishMarkedMove(connectionId);
      return;
    }
    // INVARIANT (2026-09-16, account_required rule): `row.isDefault` is the
    // raw (possibly unpinned) flag; the project-wide MCP catalog rematerialize
    // must key on the EFFECTIVE default — pinned, or the connector's sole
    // active project-owned connection — so a never-pinned solo MCP connector
    // still rematerializes on OAuth completion exactly as before this rule.
    const isEffectiveDefault =
      row.ownerType === 'project'
        ? await connectionIsEffectiveProjectDefault(row.connectorId, connectionId)
        : row.isDefault;
    const input = oauthCompletionRematerializeInput({ ...row, isDefault: isEffectiveDefault });
    if (!input) return;
    // Imported lazily: sync.ts pulls in the whole materialization graph, and
    // this module is on the OAuth request path.
    const { rematerializeCatalogAfterCredentialUpdate } = await import('./sync');
    await rematerializeCatalogAfterCredentialUpdate(input);
  } catch (error) {
    console.warn('[connector] OAuth catalog rematerialize failed', {
      connectionId,
      err: (error as Error).message,
    });
  }
}

export async function saveOAuth2Application(
  identity: ConnectionIdentity,
  application: OAuth2ApplicationInput,
  createdBy: string,
): Promise<void> {
  const configEnc = encryptProjectSecret(identity.projectId, JSON.stringify(application));
  const updateExisting = () =>
    db
      .update(connectionOAuthApplications)
      .set({ configEnc, updatedAt: new Date() })
      .where(eq(connectionOAuthApplications.connectionId, identity.connectionId))
      .returning({ applicationId: connectionOAuthApplications.applicationId });
  if ((await updateExisting()).length > 0) return;
  try {
    await db
      .insert(connectionOAuthApplications)
      .values({ ...identity, configEnc, createdBy });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    if ((await updateExisting()).length === 0) throw error;
  }
}

export async function loadOAuth2Application(connectionId: string): Promise<{
  applicationId: string;
  accountId: string;
  projectId: string;
  connectorId: string;
  connectionId: string;
  application: OAuth2ApplicationInput;
} | null> {
  const [found] = await db
    .select({ row: connectionOAuthApplications, slug: connectors.slug })
    .from(connectionOAuthApplications)
    .innerJoin(connectors, eq(connectors.connectorId, connectionOAuthApplications.connectorId))
    .where(eq(connectionOAuthApplications.connectionId, connectionId))
    .limit(1);
  if (!found) return null;
  const { row } = found;
  return {
    applicationId: row.applicationId,
    accountId: row.accountId,
    projectId: row.projectId,
    connectorId: row.connectorId,
    connectionId: row.connectionId,
    // A config this server cannot decrypt throws SecretUndecryptableError
    // (409 at the HTTP layer); saving the application again replaces it.
    application: JSON.parse(
      decryptNamedProjectSecret(
        row.projectId,
        row.configEnc,
        `The OAuth application of connector ${found.slug}`,
        'Save the OAuth application again, then reconnect the account.',
      ),
    ) as OAuth2ApplicationInput,
  };
}

/** The plaintext, or null when this server cannot decrypt the envelope. */
function decryptOrNull(projectId: string, valueEnc: string): string | null {
  try {
    return decryptProjectSecret(projectId, valueEnc);
  } catch {
    return null;
  }
}

export function redactOAuth2Application(application: OAuth2ApplicationInput) {
  const { client_secret, private_key, registration_access_token, ...view } = application;
  return {
    ...view,
    has_client_secret: !!client_secret,
    has_private_key: !!private_key,
  };
}

/**
 * The URL a connector exposes as its protected resource: the MCP server URL,
 * an HTTP connector's base URL, a GraphQL endpoint. Null for providers with no
 * single URL (composio, channel, computer, openapi without a server).
 */
export function connectorProtectedResource(
  providerType: string,
  config: Record<string, unknown>,
): { url: string; provider: ProtectedResourceProvider } | null {
  const pick = (key: string) =>
    typeof config[key] === 'string' && (config[key] as string).trim()
      ? (config[key] as string).trim()
      : null;
  switch (providerType) {
    case 'mcp': {
      const url = pick('url');
      return url ? { url, provider: 'mcp' } : null;
    }
    case 'http': {
      const url = pick('baseUrl') ?? pick('base_url');
      return url ? { url, provider: 'http' } : null;
    }
    case 'graphql': {
      const url = pick('endpoint');
      return url ? { url, provider: 'graphql' } : null;
    }
    case 'openapi': {
      const url = pick('server');
      return url ? { url, provider: 'http' } : null;
    }
    default:
      return null;
  }
}

/** The server a connection signs in for: the API it moves to, else its
 *  connector's URL. `undefined` when the connection does not exist. */
async function connectionProtectedResource(connectionId: string) {
  const [row] = await db
    .select({ providerType: connectors.providerType, config: connectors.config })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(eq(connectorConnections.connectionId, connectionId))
    .limit(1);
  if (!row) return undefined;
  const moveUrl = await connectionMoveTargetUrl({ providerType: row.providerType, connectionId });
  return moveUrl
    ? { url: moveUrl, provider: 'mcp' as const }
    : connectorProtectedResource(row.providerType, (row.config ?? {}) as Record<string, unknown>);
}

/** Run the MCP authorization discovery chain for one connection's connector. */
export async function discoverConnectionOAuth2Resource(
  input: {
    connectionId: string;
    resourceUrl?: string;
    /** Kortix's Client ID Metadata Document URL. Defaults to this deployment's. */
    clientMetadataUrl?: string;
  },
  runtime: OAuth2LifecycleRuntime = {},
): Promise<OAuth2ResourceDiscovery> {
  const own = await connectionProtectedResource(input.connectionId);
  if (own === undefined) throw new Error('Connection not found');
  const target = input.resourceUrl
    ? { url: input.resourceUrl, provider: own?.provider ?? ('http' as const) }
    : own;
  if (!target) {
    throw new Error('This connector has no server URL to discover authorization from');
  }
  // Kortix's own agent-identity servers run in this process and have no sign-in:
  // Kortix mints each account's credential (kortix-agent/provision.ts). Their
  // name does not resolve in DNS, so a probe could only fail.
  if (kortixAgentServiceForUrl(target.url)) {
    throw new Error('This connector needs no sign-in: Kortix creates each account\'s credential');
  }
  return discoverProtectedResourceOAuth2(
    {
      resourceUrl: target.url,
      provider: target.provider,
      ...(input.clientMetadataUrl ? { clientMetadataUrl: input.clientMetadataUrl } : {}),
    },
    runtime,
  );
}

/** A connection that moves its Composio connector to Kortix signs
 *  in to the catalogue app's MCP server (connectors/connector-move.ts). */
async function connectionMoveTargetUrl(row: { providerType: string; connectionId: string }): Promise<string | null> {
  if (row.providerType !== 'composio') return null;
  const { moveTargetUrlForConnection } = await import('./connector-move');
  return moveTargetUrlForConnection(row.connectionId);
}

async function kortixClientApplicationForConnection(
  connectionId: string,
): Promise<OAuth2ApplicationInput | null> {
  const [row] = await db
    .select({
      providerType: connectors.providerType,
      config: connectors.config,
      metadata: connectorConnections.metadata,
    })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(eq(connectorConnections.connectionId, connectionId))
    .limit(1);
  if (!row) return null;
  const url =
    row.providerType === 'mcp'
      ? (row.config as { url?: unknown } | null)?.url
      : await connectionMoveTargetUrl({ providerType: row.providerType, connectionId });
  return typeof url === 'string' ? kortixClientApplication(url) : null;
}

/**
 * Register Kortix as an OAuth2 client (RFC 7591) at the discovered
 * registration endpoint and save the issued client as the connection's
 * application. The callback URL is the one public redirect URI Kortix owns.
 * Without a registration endpoint: a catalogue app's Kortix client, else
 * Kortix's Client ID Metadata Document when the server reads CIMD (tldraw).
 */
export async function registerConnectionOAuth2Client(
  input: {
    identity: ConnectionIdentity;
    registration: OAuth2ClientRegistrationInput;
    callbackUrl: string;
    clientMetadataUrl: string;
    createdBy: string;
  },
  runtime: OAuth2LifecycleRuntime = {},
): Promise<OAuth2ApplicationInput> {
  const { registration } = input;
  if (!registration.registration_endpoint) {
    // No dynamic registration. A catalogue app signs in with Kortix's own
    // client and the catalogue's endpoints: nothing from the request is used.
    // Else a server that reads CIMD takes Kortix's document URL as the
    // client_id, on the endpoints its own metadata names.
    const application =
      (await kortixClientApplicationForConnection(input.identity.connectionId)) ??
      (await clientMetadataDocumentApplication(
        registration,
        undefined,
        input.clientMetadataUrl,
        runtime,
        (await connectionProtectedResource(input.identity.connectionId))?.url,
      ));
    if (!application) {
      throw new Error(
        'This authorization server does not support dynamic client registration (RFC 7591) or Client ID Metadata Documents, and Kortix has no OAuth client for this server',
      );
    }
    await saveOAuth2Application(input.identity, application, input.createdBy);
    return application;
  }
  const application = await dynamicClientApplication(
    registration,
    registration.registration_endpoint,
    { callbackUrl: input.callbackUrl, clientMetadataUrl: input.clientMetadataUrl },
    runtime,
    (await connectionProtectedResource(input.identity.connectionId))?.url,
  );
  await saveOAuth2Application(input.identity, application, input.createdBy);
  return application;
}

/**
 * Start a one-click sign-in for a connection server-side: discover the MCP
 * authorization chain, register Kortix as a client (or take Kortix's own
 * client). The URL to open is the web app's sign-in launch page
 * (`oauth2-sign-in-launch.ts`), which starts Authorization Code + PKCE in the
 * browser that opens it. Null when the server needs no sign-in or none Kortix
 * can run in one click. The same steps as the web's `startDiscoveredSignIn`,
 * for a caller with no browser of its own: an agent's connect link, a setup
 * link, the mobile app. `redirects` are already checked (`connectorReturnUri`).
 */
export async function startConnectionSignIn(input: {
  identity: ConnectionIdentity;
  initiatedBy: string;
  redirects?: { success?: string; error?: string };
}): Promise<string | null> {
  // An unreachable or refused server URL is a property of the connector the
  // user configured, not a server defect: 400, like `oauth2/discover-resource`.
  const discovery = await discoverConnectionOAuth2Resource({ connectionId: input.identity.connectionId }).catch(
    (error: unknown) => {
      throw new HTTPException(400, {
        message: `Could not discover sign-in for this MCP server: ${(error as Error).message}`,
      });
    },
  );
  if (!mcpSignInCheck(discovery).one_click) return null;
  const { callbackUrl, clientMetadataUrl } = nativeOAuth2ClientUrls(
    'http://localhost:8008/',
    config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL,
  );
  const metadata = discovery.metadata ?? {};
  await registerConnectionOAuth2Client({
    identity: input.identity,
    registration: {
      ...(discovery.registration_endpoint ? { registration_endpoint: discovery.registration_endpoint } : {}),
      ...(discovery.authorization_server ? { issuer: discovery.authorization_server } : {}),
      ...(metadata.discovery_url ? { discovery_url: metadata.discovery_url } : {}),
      ...(metadata.authorization_url ? { authorization_url: metadata.authorization_url } : {}),
      ...(metadata.token_url ? { token_url: metadata.token_url } : {}),
      ...(metadata.device_authorization_url ? { device_authorization_url: metadata.device_authorization_url } : {}),
      ...(metadata.revocation_url ? { revocation_url: metadata.revocation_url } : {}),
      ...(discovery.token_endpoint_auth_methods_supported?.length
        ? { token_endpoint_auth_methods_supported: discovery.token_endpoint_auth_methods_supported }
        : {}),
      ...(discovery.scopes.length ? { scopes: discovery.scopes } : {}),
      ...(discovery.resource ? { resource: discovery.resource } : {}),
    },
    callbackUrl,
    clientMetadataUrl,
    createdBy: input.initiatedBy,
  });
  return connectorSignInLaunchUrl({
    projectId: input.identity.projectId,
    connectionId: input.identity.connectionId,
    requestedBy: input.initiatedBy,
    ...(discovery.scopes.length ? { scopes: discovery.scopes } : {}),
    ...(input.redirects?.success ? { successRedirectUri: input.redirects.success } : {}),
    ...(input.redirects?.error ? { errorRedirectUri: input.redirects.error } : {}),
  }).url;
}

export async function discoverConfiguredOAuth2Application(
  discoveryUrl: string,
): Promise<Partial<OAuth2ApplicationInput>> {
  return discoverOAuth2Metadata(discoveryUrl);
}

/**
 * Create an authorization-code session bound to one browser: the caller sets
 * `browserBinding` as that browser's cookie (`setBrowserBindingCookie`) and the
 * callback refuses any other browser.
 */
export async function createAuthorizationCodeSession(input: {
  connectionId: string;
  browserBinding: string;
  initiatedBy: string;
  callbackUrl: string;
  scopes?: string[];
  successRedirectUri?: string;
  errorRedirectUri?: string;
}) {
  const loaded = await loadOAuth2Application(input.connectionId);
  if (!loaded) throw new Error('OAuth2 application is not configured');
  const request = buildOAuth2AuthorizationRequest(loaded.application, {
    callbackUrl: input.callbackUrl,
    scopes: input.scopes,
  });
  await db.insert(connectionOAuthSessions).values({
    applicationId: loaded.applicationId,
    accountId: loaded.accountId,
    projectId: loaded.projectId,
    connectionId: loaded.connectionId,
    initiatedBy: input.initiatedBy,
    flow: 'authorization_code',
    stateHash: request.stateHash,
    pkceVerifierEnc: encryptProjectSecret(loaded.projectId, browserBoundVerifier(request.pkceVerifier, input.browserBinding)),
    successRedirectUri: input.successRedirectUri,
    errorRedirectUri: input.errorRedirectUri,
    scopes: input.scopes ?? loaded.application.scopes,
    expiresAt: new Date(request.expiresAt),
  });
  return request;
}

/**
 * The connector a sign-in was for, as the return page names it: the display
 * name, and the catalogue icon slug when Kortix ships one. Null when the row
 * is gone.
 */
async function signInConnector(connectionId: string): Promise<
  (SignInConnector & { projectId: string; slug: string; app: string }) | null
> {
  const [row] = await db
    .select({
      projectId: connectorConnections.projectId,
      slug: connectors.slug,
      name: connectors.name,
      providerType: connectors.providerType,
      config: connectors.config,
    })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(eq(connectorConnections.connectionId, connectionId))
    .limit(1);
  if (!row) return null;
  const cfg = (row.config ?? {}) as { url?: unknown; app?: unknown };
  const catalogApp = typeof cfg.url === 'string' ? mcpAppForUrl(cfg.url) : null;
  return {
    projectId: row.projectId,
    slug: row.slug,
    // The app name the agent is told.
    app: catalogApp?.slug ?? (typeof cfg.app === 'string' && cfg.app ? cfg.app : row.slug),
    name: row.name || catalogApp?.name || row.slug,
    iconSlug: catalogApp?.icon ? catalogApp.slug : null,
  };
}

/**
 * Tell the agent that asked for this sign-in that it landed. Storing the
 * credential is the only step an MCP sign-in is sure to reach: a raw link the
 * agent handed out opens no Kortix page, so no finalize poll ever runs for it.
 */
async function notifyWaitingSession(
  waiting: string | null,
  connectionId: string,
  { initiatedBy, sessionId: signInId }: { initiatedBy: string; sessionId: string },
): Promise<void> {
  if (!waiting) return;
  try {
    const connector = await signInConnector(connectionId);
    if (!connector) return;
    const { notifyConnectorSession } = await import('./notify-session');
    await notifyConnectorSession(waiting, connector.projectId, initiatedBy, connector.slug, connector.app, { signInId });
  } catch (error) {
    logger.warn('[connector] OAuth sign-in could not notify the waiting session', {
      connectionId,
      err: (error as Error).message,
    });
  }
}

/**
 * Record which account a sign-in with Kortix's own OAuth client authorized
 * (Google: its email) as `connected_as`, and let a generic label become it.
 * Best effort: the sign-in already succeeded, a failed lookup only leaves the
 * label as it was.
 */
async function recordSignedInIdentity(
  connectionId: string,
  application: Pick<OAuth2ApplicationInput, 'issuer' | 'client_id'>,
  accessToken: string,
): Promise<void> {
  const identity = kortixClientIdentity(application);
  if (!identity) return;
  try {
    const response = await safeEgressFetch(identity.url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const body = (await response.json()) as Record<string, unknown>;
    const value = body[identity.field];
    if (typeof value !== 'string' || !value.trim()) return;
    const connectedAs = value.trim();
    await db
      .update(connectorConnections)
      .set({ metadata: sql`${connectorConnections.metadata} || ${JSON.stringify({ [CONNECTED_AS_KEY]: connectedAs })}::jsonb`, updatedAt: new Date() })
      .where(eq(connectorConnections.connectionId, connectionId));
    await relabelToIdentity({ connectionId, identity: connectedAs });
  } catch (error) {
    logger.debug('[connector] signed-in identity lookup failed', { connectionId, err: (error as Error).message });
  }
}

interface AuthorizationCodeCallback {
  stateHash: string;
  browserBinding?: string;
  code?: string;
  providerError?: string;
  callbackUrl: string;
  /** RFC 9207 `iss` from the authorization response, when the server sent one. */
  issuer?: string;
}

interface AuthorizationCodeResult {
  redirectUri: string | null;
  ok: boolean;
  errorCode?: string;
  connector?: SignInConnector | null;
}

type ClaimedAuthorizationCodeSession = typeof connectionOAuthSessions.$inferSelect;

export async function completeAuthorizationCodeSession(
  input: AuthorizationCodeCallback,
): Promise<AuthorizationCodeResult> {
  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(connectionOAuthSessions)
      .where(
        and(
          eq(connectionOAuthSessions.stateHash, input.stateHash),
          eq(connectionOAuthSessions.flow, 'authorization_code'),
          eq(connectionOAuthSessions.status, 'pending'),
          isNull(connectionOAuthSessions.consumedAt),
          gt(connectionOAuthSessions.expiresAt, new Date()),
        ),
      )
      .limit(1)
      .for('update');
    if (!row) return null;
    const verifier = row.pkceVerifierEnc ? decryptProjectSecret(row.projectId, row.pkceVerifierEnc) : '';
    if (!browserBindingMatches(verifier, input.browserBinding)) return null;
    await tx
      .update(connectionOAuthSessions)
      .set({ status: 'consumed', consumedAt: new Date(), updatedAt: new Date() })
      .where(eq(connectionOAuthSessions.sessionId, row.sessionId));
    return row;
  });
  if (!claimed) return repeatedCallbackResult(input);
  const result = await finishAuthorizationCodeSession(claimed, input);
  await recordAuthorizationCodeOutcome(claimed.sessionId, result);
  return result;
}

/** The outcome a repeated callback for this state reports. */
async function recordAuthorizationCodeOutcome(sessionId: string, result: Pick<AuthorizationCodeResult, 'ok' | 'errorCode'>) {
  await db
    .update(connectionOAuthSessions)
    .set({ status: result.ok ? 'active' : 'error', errorCode: result.ok ? null : (result.errorCode ?? null), updatedAt: new Date() })
    .where(eq(connectionOAuthSessions.sessionId, sessionId))
    .catch((error: unknown) => logger.warn('[oauth2] could not record the sign-in outcome', { err: (error as Error).message }));
}

/** How long a repeated callback reports the first one's result. */
const REPEATED_CALLBACK_WINDOW_MS = 5 * 60_000;
/** How long a repeated callback waits for the first one to finish. */
const REPEATED_CALLBACK_WAIT_MS = 20_000;
const REPEATED_CALLBACK_POLL_MS = 250;

/**
 * A provider can send the browser to the callback twice for one consent (a
 * double submit), each time with a new code. The first call redeems its code;
 * the second finds the state used. For the same browser, within a few minutes,
 * the second reports the first call's result (waiting while it still runs)
 * instead of "this sign-in link expired". It redeems nothing.
 */
async function repeatedCallbackResult(input: AuthorizationCodeCallback): Promise<AuthorizationCodeResult> {
  const expired: AuthorizationCodeResult = { redirectUri: null, ok: false, errorCode: 'invalid_state' };
  const deadline = Date.now() + REPEATED_CALLBACK_WAIT_MS;
  while (true) {
    const [row] = await db
      .select()
      .from(connectionOAuthSessions)
      .where(
        and(
          eq(connectionOAuthSessions.stateHash, input.stateHash),
          eq(connectionOAuthSessions.flow, 'authorization_code'),
          isNotNull(connectionOAuthSessions.consumedAt),
          gt(connectionOAuthSessions.consumedAt, new Date(Date.now() - REPEATED_CALLBACK_WINDOW_MS)),
        ),
      )
      .limit(1);
    if (!row) return expired;
    const verifier = row.pkceVerifierEnc ? decryptProjectSecret(row.projectId, row.pkceVerifierEnc) : '';
    if (!browserBindingMatches(verifier, input.browserBinding)) return expired;
    if (row.status === 'active' || row.status === 'error') {
      const ok = row.status === 'active';
      const errorCode = ok ? undefined : (row.errorCode ?? 'authorization_failed');
      const connector = await signInConnector(row.connectionId);
      const shown = connector ? { name: connector.name, iconSlug: connector.iconSlug } : null;
      return ok
        ? { connector: shown, redirectUri: row.successRedirectUri, ok: true }
        : { connector: shown, redirectUri: row.errorRedirectUri, ok: false, errorCode };
    }
    if (row.status !== 'consumed' || Date.now() >= deadline) return expired;
    await new Promise((resolve) => setTimeout(resolve, REPEATED_CALLBACK_POLL_MS));
  }
}

async function finishAuthorizationCodeSession(
  claimed: ClaimedAuthorizationCodeSession,
  input: AuthorizationCodeCallback,
): Promise<AuthorizationCodeResult> {
  const connector = await signInConnector(claimed.connectionId);
  const shown = connector ? { name: connector.name, iconSlug: connector.iconSlug } : null;
  if (!(await authorizationCanCompleteOAuth(claimed.connectionId, claimed.initiatedBy))) {
    return {
      connector: shown,
      redirectUri: claimed.errorRedirectUri,
      ok: false,
      // Kept verbatim: the public callback contract has carried this code since
      // the strategy flag existed, and a redirect that renames its reason breaks
      // every page that reads it. What it now means is "the account stopped
      // being reachable by the person who started the flow".
      errorCode: 'authorization_strategy_changed',
    };
  }
  if (input.providerError || !input.code) {
    const errorCode =
      input.providerError && /^[A-Za-z0-9_.-]{1,128}$/.test(input.providerError)
        ? input.providerError
        : 'authorization_failed';
    await failConnection(claimed.connectionId);
    return { connector: shown, redirectUri: claimed.errorRedirectUri, ok: false, errorCode };
  }
  try {
    const loaded = await loadOAuth2Application(claimed.connectionId);
    if (!loaded || !claimed.pkceVerifierEnc) throw new Error('OAuth2 session is incomplete');
    // RFC 9207 / SEP-2468: reject a code minted by a different authorization
    // server BEFORE redeeming it. This is the authorization-code-injection
    // defence and it has to happen ahead of the token request.
    const issuerVerdict = validateAuthorizationIssuer({
      received: input.issuer,
      recorded: loaded.application.issuer,
    });
    if (!issuerVerdict.ok) {
      await failConnection(claimed.connectionId);
      return {
        connector: shown,
        redirectUri: claimed.errorRedirectUri,
        ok: false,
        errorCode: issuerVerdict.errorCode,
      };
    }
    const token = await exchangeOAuth2AuthorizationCode(
      loaded.application,
      {
        code: input.code,
        callbackUrl: input.callbackUrl,
        pkceVerifier: unboundVerifier(decryptProjectSecret(claimed.projectId, claimed.pkceVerifierEnc)),
      },
    );
    const waiting = await upsertConnectionCredential({
      projectId: loaded.projectId,
      connectorId: loaded.connectorId,
      connectionId: loaded.connectionId,
      value: createStoredDelegatedCredential(loaded.application, token),
      kind: 'oauth2_delegated',
      createdBy: claimed.initiatedBy,
      // A revoke that landed after this sign-in started wins.
      startedAt: claimed.createdAt,
    });
    // Told now, not after the lookups below: the request is already spent.
    await notifyWaitingSession(waiting, loaded.connectionId, claimed);
    // Connected: a repeated callback reports it now, not after the refresh below.
    await recordAuthorizationCodeOutcome(claimed.sessionId, { ok: true });
    await recordSignedInIdentity(loaded.connectionId, loaded.application, token.access_token);
    // The catalog was last fetched WITHOUT this credential, so the connector is
    // very likely sitting on a 401. Refetch before the user sees the result.
    await rematerializeAfterOAuthCompletion(loaded.connectionId);
    return { connector: shown, redirectUri: claimed.successRedirectUri, ok: true };
  } catch (error) {
    // The redirect only carries `token_exchange_failed`; the cause lives here.
    logger.warn('[connector] OAuth code exchange failed', {
      connectionId: claimed.connectionId,
      err: (error as Error).message,
      ...(error instanceof OAuth2TokenRequestError && error.description ? { providerReason: error.description } : {}),
    });
    if (error instanceof ConnectionRevokedError) {
      return { connector: shown, redirectUri: claimed.errorRedirectUri, ok: false, errorCode: 'connection_revoked' };
    }
    await failConnection(claimed.connectionId);
    return {
      connector: shown,
      redirectUri: claimed.errorRedirectUri,
      ok: false,
      errorCode: 'token_exchange_failed',
    };
  }
}

export async function createDeviceAuthorizationSession(input: {
  connectionId: string;
  initiatedBy: string;
  scopes?: string[];
}) {
  const loaded = await loadOAuth2Application(input.connectionId);
  if (!loaded) throw new Error('OAuth2 application is not configured');
  const application = {
    ...loaded.application,
    scopes: input.scopes ?? loaded.application.scopes,
  };
  const started = await startOAuth2DeviceAuthorization(application);
  const [session] = await db
    .insert(connectionOAuthSessions)
    .values({
      applicationId: loaded.applicationId,
      accountId: loaded.accountId,
      projectId: loaded.projectId,
      connectionId: loaded.connectionId,
      initiatedBy: input.initiatedBy,
      flow: 'device_authorization',
      deviceCodeEnc: encryptProjectSecret(loaded.projectId, started.deviceCode),
      scopes: application.scopes,
      intervalSeconds: started.intervalSeconds,
      nextPollAt: new Date(Date.now() + started.intervalSeconds * 1000),
      expiresAt: new Date(started.expiresAt),
    })
    .returning({ sessionId: connectionOAuthSessions.sessionId });
  return { ...started, sessionId: session!.sessionId };
}

export async function pollDeviceAuthorizationSession(input: {
  connectionId: string;
  sessionId: string;
  initiatedBy: string;
}) {
  // A malformed id is an unknown session; at the uuid column it would be a 22P02.
  if (!isUuid(input.sessionId)) throw new Error('OAuth2 device session not found');
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${input.sessionId}::text, 0))`,
    );
    const [session] = await tx
      .select()
      .from(connectionOAuthSessions)
      .where(
        and(
          eq(connectionOAuthSessions.sessionId, input.sessionId),
          eq(connectionOAuthSessions.connectionId, input.connectionId),
          eq(connectionOAuthSessions.initiatedBy, input.initiatedBy),
          eq(connectionOAuthSessions.flow, 'device_authorization'),
        ),
      )
      .limit(1);
    if (!session) throw new Error('OAuth2 device session not found');
    if (session.status === 'active') return { status: 'active' as const };
    // A finished session never polls the provider again: a revoke expired it,
    // or the provider answered expired or denied.
    if (session.status === 'expired') return { status: 'expired' as const };
    if (session.status !== 'pending') {
      return { status: 'error' as const, error_code: session.errorCode ?? 'authorization_failed' };
    }
    if (session.expiresAt <= new Date()) {
      await tx
        .update(connectionOAuthSessions)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(connectionOAuthSessions.sessionId, session.sessionId));
      return { status: 'expired' as const };
    }
    if (session.nextPollAt && session.nextPollAt > new Date()) {
      return { status: 'pending' as const };
    }
    const loaded = await loadOAuth2Application(session.connectionId);
    if (!loaded || !session.deviceCodeEnc) throw new Error('OAuth2 device session is incomplete');
    const result = await pollOAuth2DeviceAuthorization(
      { ...loaded.application, scopes: session.scopes ?? loaded.application.scopes },
      decryptProjectSecret(session.projectId, session.deviceCodeEnc),
    );
    const interval = Math.min(
      300,
      (session.intervalSeconds ?? 5) + (result.status === 'slow_down' ? 5 : 0),
    );
    if (result.status === 'pending' || result.status === 'slow_down') {
      await tx
        .update(connectionOAuthSessions)
        .set({
          intervalSeconds: interval,
          nextPollAt: new Date(Date.now() + interval * 1000),
          updatedAt: new Date(),
        })
        .where(eq(connectionOAuthSessions.sessionId, session.sessionId));
      return { status: 'pending' as const };
    }
    if (result.status === 'expired' || result.status === 'denied') {
      await tx
        .update(connectionOAuthSessions)
        .set({
          status: 'error',
          errorCode: result.status === 'denied' ? 'access_denied' : 'expired_token',
          consumedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(connectionOAuthSessions.sessionId, session.sessionId));
      return { status: 'error' as const, error_code: result.status };
    }
    try {
      const waiting = await upsertConnectionCredential({
        projectId: loaded.projectId,
        connectorId: loaded.connectorId,
        connectionId: loaded.connectionId,
        value: createStoredDelegatedCredential(loaded.application, result.token),
        kind: 'oauth2_delegated',
        createdBy: session.initiatedBy,
        // A revoke that landed after this sign-in started wins.
        startedAt: session.createdAt,
      });
      await notifyWaitingSession(waiting, loaded.connectionId, session);
    } catch (error) {
      if (!(error instanceof ConnectionRevokedError)) throw error;
      await tx
        .update(connectionOAuthSessions)
        .set({ status: 'error', errorCode: 'connection_revoked', consumedAt: new Date(), updatedAt: new Date() })
        .where(eq(connectionOAuthSessions.sessionId, session.sessionId));
      return { status: 'error' as const, error_code: 'connection_revoked' };
    }
    await rematerializeAfterOAuthCompletion(loaded.connectionId);
    await tx
      .update(connectionOAuthSessions)
      .set({ status: 'active', consumedAt: new Date(), updatedAt: new Date() })
      .where(eq(connectionOAuthSessions.sessionId, session.sessionId));
    return {
      status: 'active' as const,
      expires_at: new Date(result.token.expires_at).toISOString(),
      scopes: result.token.scopes,
    };
  });
}

/**
 * The first sign-in begun at or after `since` that stored a token on the
 * account. A connect link asks with its mint time: a token's age does not answer
 * for the link, because a refresh and an older sign-in that lands late both
 * rewrite the token.
 */
export async function landedSignInId(connectionId: string, since: Date): Promise<string | null> {
  const [row] = await db
    .select({ sessionId: connectionOAuthSessions.sessionId })
    .from(connectionOAuthSessions)
    .where(
      and(
        eq(connectionOAuthSessions.connectionId, connectionId),
        eq(connectionOAuthSessions.status, 'active'),
        gte(connectionOAuthSessions.createdAt, since),
      ),
    )
    .orderBy(asc(connectionOAuthSessions.createdAt))
    .limit(1);
  return row?.sessionId ?? null;
}

/**
 * Whether the account's MCP sign-in is done. A token alone does not say it: a
 * session can ask to sign in again on an account that still holds an older one,
 * and that request stays open until its own sign-in stores a new credential.
 */
export async function connectionSignInFinished(connectionId: string): Promise<boolean> {
  const [row] = await db
    .select({ metadata: connectorConnections.metadata })
    .from(connectorConnections)
    .where(eq(connectorConnections.connectionId, connectionId))
    .limit(1);
  return !readRequestingSessionId(row?.metadata) && (await oauth2ConnectionStatus(connectionId)).status === 'active';
}

export async function oauth2ConnectionStatus(connectionId: string) {
  const [credential] = await db
    .select({
      valueEnc: connectionCredentials.valueEnc,
      kind: connectionCredentials.kind,
      projectId: connectionOAuthApplications.projectId,
      connectionStatus: connectorConnections.status,
    })
    .from(connectionOAuthApplications)
    .innerJoin(
      connectorConnections,
      eq(connectorConnections.connectionId, connectionOAuthApplications.connectionId),
    )
    .leftJoin(connectionCredentials, eq(connectionCredentials.connectionId, connectionId))
    .where(eq(connectionOAuthApplications.connectionId, connectionId))
    .limit(1);
  if (!credential) return { status: 'not_configured' as const };
  if (credential.connectionStatus === 'revoked') return { status: 'revoked' as const };
  if (!credential.valueEnc || credential.kind !== 'oauth2_delegated') {
    return { status: 'ready' as const };
  }
  const value = decryptOrNull(credential.projectId, credential.valueEnc);
  if (value === null) return { status: 'error' as const, error_code: 'credential_undecryptable' };
  const stored = parseDelegatedCredential(value);
  if (!stored) return { status: 'error' as const, error_code: 'invalid_credential' };
  return {
    status: 'active' as const,
    expires_at: new Date(stored.token.expires_at).toISOString(),
    scopes: stored.token.scopes,
  };
}

/**
 * Whether another live connection holds the same upstream grant: it signed in
 * through the same Kortix client (issuer and client id) as the same account
 * (`connected_as`). Google keeps one grant per account for a client, so
 * revoking any token of it ends every connection of that account, in every
 * workspace (2026-11-20: disconnecting Drive broke Calendar with a 401).
 */
async function anotherConnectionHoldsGrant(connectionId: string, application: OAuth2ApplicationInput): Promise<boolean> {
  if (!kortixClientHasOneGrantPerAccount(application)) return false;
  const [own] = await db
    .select({ metadata: connectorConnections.metadata })
    .from(connectorConnections)
    .where(eq(connectorConnections.connectionId, connectionId))
    .limit(1);
  const account = connectedAsOf(own?.metadata);
  // An unnamed account cannot be matched: revoke, as before.
  if (!account) return false;
  const others = await db
    .select({ projectId: connectionOAuthApplications.projectId, configEnc: connectionOAuthApplications.configEnc })
    .from(connectorConnections)
    .innerJoin(connectionOAuthApplications, eq(connectionOAuthApplications.connectionId, connectorConnections.connectionId))
    .innerJoin(connectionCredentials, eq(connectionCredentials.connectionId, connectorConnections.connectionId))
    .where(
      and(
        ne(connectorConnections.connectionId, connectionId),
        eq(connectorConnections.status, 'active'),
        sql`lower(${connectorConnections.metadata} ->> ${CONNECTED_AS_KEY}) = lower(${account})`,
      ),
    );
  return others.some((row) => {
    const value = decryptOrNull(row.projectId, row.configEnc);
    if (value === null) return false;
    try {
      const other = JSON.parse(value) as Pick<OAuth2ApplicationInput, 'issuer' | 'client_id'>;
      return other.issuer === application.issuer && other.client_id === application.client_id;
    } catch {
      return false;
    }
  });
}

interface UpstreamRevocation {
  application: OAuth2ApplicationInput;
  token: string;
  tokenTypeHint: 'access_token' | 'refresh_token';
}

/**
 * Disconnect: delete the local credential, mark the connection revoked, then
 * revoke the token upstream. A Kortix Google connection skips the upstream
 * revoke while another live connection holds the same grant
 * (`anotherConnectionHoldsGrant`); the account's last connection revokes it.
 *
 * The upstream calls run after the commit: the revocation URL is part of the
 * connection's application, and a slow endpoint must not hold a pooled
 * connection. A failed call does not undo the disconnect; it is logged.
 */
export async function revokeConnectionOAuth2(connectionId: string, runtime: OAuth2LifecycleRuntime = {}): Promise<void> {
  const upstream: UpstreamRevocation[] = [];
  await withDbTransaction(() => revokeConnectionOAuth2Locked(connectionId, upstream));
  const revokeUpstream = async () => {
    for (const call of upstream) {
      await revokeOAuth2Token(call.application, call.token, call.tokenTypeHint, runtime).catch((error: unknown) => {
        logger.warn('[oauth2] upstream token revocation failed after disconnect', {
          connectionId,
          tokenTypeHint: call.tokenTypeHint,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  };
  // Called inside an outer transaction: revoke once that one commits.
  if (!afterDbCommit(() => void revokeUpstream())) await revokeUpstream();
}

async function revokeConnectionOAuth2Locked(connectionId: string, upstream: UpstreamRevocation[]): Promise<void> {
  await assertGitHostingConnectionsUnreferenced(eq(connectorConnections.connectionId, connectionId));
  // An application or a token this server cannot decrypt cannot be revoked
  // upstream. The local credential is still deleted: a revoke must not fail on
  // the state it clears.
  const loaded = await loadOAuth2Application(connectionId).catch((error: unknown) => {
    if (error instanceof SecretUndecryptableError) return 'undecryptable' as const;
    throw error;
  });
  if (!loaded) return;
  const app = loaded === 'undecryptable' ? null : loaded;
  const [credential] = await db
    .select({ credentialId: connectionCredentials.credentialId, valueEnc: connectionCredentials.valueEnc })
    .from(connectionCredentials)
    .where(eq(connectionCredentials.connectionId, connectionId))
    .limit(1);
  if (credential) {
    const value = app ? decryptOrNull(app.projectId, credential.valueEnc) : null;
    const stored = value === null ? null : parseDelegatedCredential(value);
    const sharedGrant =
      app && stored && app.application.revocation_url
        ? await anotherConnectionHoldsGrant(connectionId, app.application).catch(() => false)
        : false;
    if (app && stored && app.application.revocation_url && !sharedGrant) {
      if (stored.token.refresh_token) {
        upstream.push({ application: app.application, token: stored.token.refresh_token, tokenTypeHint: 'refresh_token' });
      }
      upstream.push({ application: app.application, token: stored.token.access_token, tokenTypeHint: 'access_token' });
    }
    await db
      .delete(connectionCredentials)
      .where(eq(connectionCredentials.credentialId, credential.credentialId));
  }
  await revokeConnections(eq(connectorConnections.connectionId, connectionId));
}

/**
 * The public OAuth callback. `browserBinding` reads the binding cookie this
 * browser holds for the callback's state (`readBrowserBindingCookie`).
 */
export async function handleNativeOAuth2Callback(
  requestUrl: string,
  browserBinding: (state: string) => string | undefined,
) {
  const url = new URL(requestUrl);
  const state = url.searchParams.get('state');
  if (!state || state.length > 1024) {
    return nativeOAuth2CallbackResponse(
      { ok: false, redirectUri: null, errorCode: 'invalid_state' },
      config.FRONTEND_URL,
    );
  }
  const callback = nativeOAuth2CallbackUrl(requestUrl, config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL);
  const result = await completeAuthorizationCodeSession({
    stateHash: createHash('sha256').update(state).digest('hex'),
    browserBinding: browserBinding(state),
    code: url.searchParams.get('code') ?? undefined,
    providerError: url.searchParams.get('error') ?? undefined,
    callbackUrl: callback,
    issuer: url.searchParams.get('iss') ?? undefined,
  });
  return nativeOAuth2CallbackResponse(result, config.FRONTEND_URL);
}
