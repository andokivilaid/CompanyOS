/**
 * Authorization discovery for a protected resource — the MCP authorization
 * chain (MCP spec 2025-06-18 §Authorization, 2025-11-25 for CIMD):
 *
 *   probe the resource → `WWW-Authenticate: Bearer resource_metadata="…"`
 *   → RFC 9728 protected resource metadata → `authorization_servers[0]`
 *   → RFC 8414 / OIDC authorization-server metadata → endpoints,
 *     `registration_endpoint` (RFC 7591) or
 *     `client_id_metadata_document_supported` (CIMD), supported auth
 *     methods, PKCE.
 *
 * Every step is best-effort with a documented fallback, so a partially
 * compliant server still yields whatever can be filled in and a list of
 * warnings that explain what could not. Nothing here stores state or retains
 * credentials; it interprets metadata only.
 */
import type { OAuth2ApplicationInput } from '@kortix/api-contract';
import { config } from '../config';
import { kortixClientApplication } from './mcp-apps';
import { nativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocumentEndpoints, clientMetadataDocumentIsFetchable } from './oauth2-client-metadata';
import { issuerSharesResourceSite } from './oauth2-issuer-site';
import {
  type AuthorizationServerMetadata,
  type OAuth2LifecycleRuntime,
  boundedJson,
  fetchAuthorizationServerMetadata,
  httpsMetadataUrl,
  providerFetch,
} from './oauth2-lifecycle';
import { closedRegistrationMessage, closedRegistrationVendor } from './oauth2-closed-registration';

export type ProtectedResourceProvider = 'mcp' | 'http' | 'graphql';

export interface ProtectedResourceOAuth2Discovery {
  /** The URL that was probed (the connector's MCP URL / base URL / endpoint). */
  resource_url: string;
  /** False when the resource answered the unauthenticated probe with 2xx. */
  requires_authorization: boolean;
  /** RFC 8707 resource indicator: PRM `resource`, else the probed URL. */
  resource?: string;
  resource_name?: string;
  protected_resource_metadata_url?: string;
  /** Issuer of the authorization server that was resolved. */
  authorization_server?: string;
  /** Endpoints ready to be saved as the connection's OAuth2 application. */
  metadata?: Partial<OAuth2ApplicationInput>;
  /** RFC 7591 endpoint when the server supports dynamic client registration. */
  registration_endpoint?: string;
  /** Kortix signs in with its own OAuth client (a catalogue app with no
   *  dynamic registration); register without `registration_endpoint`. */
  kortix_client?: boolean;
  /** Kortix signs in with its Client ID Metadata Document URL as the
   *  client_id: the server reads CIMD and publishes no registration
   *  endpoint (tldraw). Register without `registration_endpoint`. */
  client_id_metadata_document?: boolean;
  /** Set when the server registers only clients its vendor approved: why. */
  registration_refused?: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
  /** Scopes to request: `WWW-Authenticate scope`, else PRM, else AS-wide. */
  scopes: string[];
  warnings: string[];
}

interface ChallengeHints {
  resourceMetadataUrl?: string;
  scopes?: string[];
}

function parseChallenge(value: string | null): ChallengeHints {
  const raw = value?.trim() ?? '';
  if (!/^bearer\b/i.test(raw)) return {};
  const resourceMetadataUrl = httpsMetadataUrl(
    raw.match(/(?:^|[\s,])resource_metadata\s*=\s*"([^"]+)"/i)?.[1],
  );
  const scope = raw.match(/(?:^|[\s,])scope\s*=\s*"([^"]*)"/i)?.[1];
  const scopes = scope?.split(/\s+/).filter(Boolean);
  return {
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    ...(scopes?.length ? { scopes } : {}),
  };
}

async function probe(
  resourceUrl: string,
  provider: ProtectedResourceProvider,
  runtime: OAuth2LifecycleRuntime,
): Promise<Response> {
  if (provider === 'mcp') {
    return providerFetch(
      resourceUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      },
      runtime,
    );
  }
  return providerFetch(
    resourceUrl,
    { method: 'GET', headers: { accept: 'application/json, */*' } },
    runtime,
  );
}

function wellKnown(base: URL, suffix: string, pathInsertion: boolean): string {
  const path = base.pathname.replace(/\/+$/, '');
  return pathInsertion && path
    ? `${base.origin}/.well-known/${suffix}${path}`
    : `${base.origin}/.well-known/${suffix}`;
}

/** RFC 9728 §3: the well-known PRM location, with the resource path inserted. */
function protectedResourceMetadataCandidates(resourceUrl: URL): string[] {
  const withPath = wellKnown(resourceUrl, 'oauth-protected-resource', true);
  const root = wellKnown(resourceUrl, 'oauth-protected-resource', false);
  return withPath === root ? [root] : [withPath, root];
}

/** MCP spec discovery order for an issuer: RFC 8414 path-insertion, then OIDC
 * path-insertion, then OIDC path-appending; root forms when the issuer has no
 * path. */
export function authorizationServerMetadataCandidates(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  if (!path) {
    return [
      `${url.origin}/.well-known/oauth-authorization-server`,
      `${url.origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
}

interface ProtectedResourceMetadata {
  url: string;
  resource?: string;
  resource_name?: string;
  authorization_servers: string[];
  scopes_supported?: string[];
}

async function fetchProtectedResourceMetadata(
  url: string,
  runtime: OAuth2LifecycleRuntime,
): Promise<ProtectedResourceMetadata | null> {
  let response: Response;
  try {
    response = await providerFetch(
      url,
      { method: 'GET', headers: { accept: 'application/json' } },
      runtime,
    );
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const payload = await boundedJson(response);
  const servers = Array.isArray(payload.authorization_servers)
    ? payload.authorization_servers
        .map((value: unknown) => httpsMetadataUrl(value))
        .filter((value): value is string => !!value)
    : [];
  if (servers.length === 0) return null;
  return {
    url,
    ...(httpsMetadataUrl(payload.resource) ? { resource: httpsMetadataUrl(payload.resource) } : {}),
    ...(typeof payload.resource_name === 'string' && payload.resource_name.trim()
      ? { resource_name: payload.resource_name.trim().slice(0, 256) }
      : {}),
    authorization_servers: servers,
    ...(Array.isArray(payload.scopes_supported)
      ? {
          scopes_supported: payload.scopes_supported.filter(
            (scope: unknown): scope is string => typeof scope === 'string',
          ),
        }
      : {}),
  };
}

async function resolveAuthorizationServer(
  issuer: string,
  runtime: OAuth2LifecycleRuntime,
): Promise<AuthorizationServerMetadata | null> {
  for (const candidate of authorizationServerMetadataCandidates(issuer)) {
    try {
      const metadata = await fetchAuthorizationServerMetadata(candidate, runtime);
      if (metadata.application.token_url || metadata.application.authorization_url) {
        return metadata;
      }
    } catch {
      /* try the next documented location */
    }
  }
  return null;
}

/** The URL this deployment serves its Client ID Metadata Document at: from
 *  the public API origin, the same one the callback is registered with. */
function deploymentClientMetadataUrl(): string {
  return nativeOAuth2ClientUrls('http://localhost:8008/', config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL)
    .clientMetadataUrl;
}

/**
 * Kortix can sign in with its Client ID Metadata Document URL as the
 * client_id, with no registration: the server reads CIMD, publishes no
 * registration endpoint, is the issuer discovery named, sits on the MCP
 * server's own site, and owns its
 * endpoints; and a server can fetch the document (a public https API). The
 * same checks `clientMetadataDocumentApplication` makes when Kortix registers.
 */
function signsInWithClientMetadataDocument(
  authorizationServer: AuthorizationServerMetadata,
  issuer: string | undefined,
  clientMetadataUrl: string,
  resourceUrl: string,
): boolean {
  return (
    !authorizationServer.registration_endpoint &&
    issuerSharesResourceSite(issuer, resourceUrl) &&
    clientMetadataDocumentIsFetchable(clientMetadataUrl) &&
    authorizationServer.issuer === issuer &&
    clientMetadataDocumentEndpoints(authorizationServer) !== null
  );
}

export async function discoverProtectedResourceOAuth2(
  input: {
    resourceUrl: string;
    provider: ProtectedResourceProvider;
    /** Kortix's Client ID Metadata Document URL. Defaults to this deployment's. */
    clientMetadataUrl?: string;
  },
  runtime: OAuth2LifecycleRuntime = {},
): Promise<ProtectedResourceOAuth2Discovery> {
  const kortix = kortixClientApplication(input.resourceUrl);
  if (kortix) return kortixClientDiscovery(input.resourceUrl, kortix);
  const resourceUrl = new URL(input.resourceUrl);
  const warnings: string[] = [];
  const response = await probe(input.resourceUrl, input.provider, runtime);
  if (response.ok) {
    return {
      resource_url: input.resourceUrl,
      requires_authorization: false,
      scopes: [],
      warnings,
    };
  }
  if (response.status !== 401 && response.status !== 403) {
    warnings.push(
      `The server answered the unauthenticated probe with HTTP ${response.status}; it may not use OAuth.`,
    );
  }
  const hints = parseChallenge(response.headers.get('www-authenticate'));

  const prmCandidates = [
    ...(hints.resourceMetadataUrl ? [hints.resourceMetadataUrl] : []),
    ...protectedResourceMetadataCandidates(resourceUrl),
  ];
  let prm: ProtectedResourceMetadata | null = null;
  for (const candidate of [...new Set(prmCandidates)]) {
    prm = await fetchProtectedResourceMetadata(candidate, runtime);
    if (prm) break;
  }

  let authorizationServer: AuthorizationServerMetadata | null = null;
  let issuer: string | undefined;
  if (prm) {
    for (const candidate of prm.authorization_servers) {
      authorizationServer = await resolveAuthorizationServer(candidate, runtime);
      if (authorizationServer) {
        issuer = candidate;
        break;
      }
    }
    if (!authorizationServer) {
      warnings.push(
        'Protected resource metadata names an authorization server whose metadata could not be read.',
      );
    }
  } else {
    warnings.push(
      'No protected resource metadata (RFC 9728) was published; tried the authorization server at the resource origin instead.',
    );
    authorizationServer = await resolveAuthorizationServer(resourceUrl.origin, runtime);
    if (authorizationServer) issuer = authorizationServer.issuer ?? resourceUrl.origin;
  }

  const resource = prm?.resource ?? input.resourceUrl;
  const scopes =
    hints.scopes ??
    prm?.scopes_supported ??
    authorizationServer?.scopes_supported ??
    [];

  if (!authorizationServer) {
    warnings.push(
      'No authorization server metadata could be discovered. Enter the OAuth2 endpoints manually.',
    );
    return {
      resource_url: input.resourceUrl,
      requires_authorization: true,
      resource,
      ...(prm?.resource_name ? { resource_name: prm.resource_name } : {}),
      ...(prm ? { protected_resource_metadata_url: prm.url } : {}),
      scopes,
      warnings,
    };
  }

  const metadata: Partial<OAuth2ApplicationInput> = {
    ...authorizationServer.application,
    resource,
  };
  for (const key of Object.keys(metadata) as (keyof OAuth2ApplicationInput)[]) {
    if (metadata[key] === undefined) delete metadata[key];
  }
  // A server that registers only clients its vendor approved is not
  // one-click: its endpoint would refuse Kortix (oauth2-closed-registration.ts).
  const closedVendor = closedRegistrationVendor(authorizationServer.registration_endpoint);
  const registrationEndpoint = closedVendor ? undefined : authorizationServer.registration_endpoint;
  // No registration endpoint, but the server reads Client ID Metadata
  // Documents (MCP spec 2025-11-25): Kortix's document URL is its client_id.
  const clientMetadataDocument = signsInWithClientMetadataDocument(
    authorizationServer,
    issuer,
    input.clientMetadataUrl ?? deploymentClientMetadataUrl(),
    input.resourceUrl,
  );
  if (!authorizationServer.registration_endpoint && !clientMetadataDocument) {
    warnings.push(
      'The authorization server does not advertise dynamic client registration (RFC 7591); a pre-registered client_id is required.',
    );
  }

  return {
    resource_url: input.resourceUrl,
    requires_authorization: true,
    resource,
    ...(prm?.resource_name ? { resource_name: prm.resource_name } : {}),
    ...(prm ? { protected_resource_metadata_url: prm.url } : {}),
    ...(issuer ? { authorization_server: issuer } : {}),
    metadata,
    ...(registrationEndpoint ? { registration_endpoint: registrationEndpoint } : {}),
    ...(clientMetadataDocument ? { client_id_metadata_document: true } : {}),
    ...(closedVendor ? { registration_refused: closedRegistrationMessage(closedVendor) } : {}),
    ...(authorizationServer.token_endpoint_auth_methods_supported
      ? {
          token_endpoint_auth_methods_supported:
            authorizationServer.token_endpoint_auth_methods_supported,
        }
      : {}),
    ...(authorizationServer.code_challenge_methods_supported
      ? { code_challenge_methods_supported: authorizationServer.code_challenge_methods_supported }
      : {}),
    scopes,
    warnings,
  };
}

/**
 * A catalogue app Kortix signs in to with its own OAuth client
 * (`connectors/mcp-apps.ts`): the endpoints and scopes come from the
 * catalogue, never from the server, and the client stays on the server. Not
 * probed: Google's servers answer an unauthenticated probe with 200.
 */
function kortixClientDiscovery(
  resourceUrl: string,
  application: OAuth2ApplicationInput,
): ProtectedResourceOAuth2Discovery {
  return {
    resource_url: resourceUrl,
    requires_authorization: true,
    resource: resourceUrl,
    ...(application.issuer ? { authorization_server: application.issuer } : {}),
    metadata: {
      ...(application.issuer ? { issuer: application.issuer } : {}),
      ...(application.authorization_url ? { authorization_url: application.authorization_url } : {}),
      ...(application.token_url ? { token_url: application.token_url } : {}),
      ...(application.revocation_url ? { revocation_url: application.revocation_url } : {}),
    },
    kortix_client: true,
    scopes: application.scopes ?? [],
    warnings: [],
  };
}

/**
 * Whether Kortix can sign in to a server with nothing but the user's consent:
 * it publishes OAuth endpoints and lets Kortix register itself (RFC 7591),
 * or takes Kortix's own client or its Client ID Metadata Document.
 * The same test as the web's `autoConnectPlan` 'register' plan.
 */
export function mcpSignInCheck(discovery: ProtectedResourceOAuth2Discovery): {
  requires_sign_in: boolean;
  one_click: boolean;
} {
  const endpoints = !!(discovery.metadata?.authorization_url || discovery.metadata?.token_url);
  return {
    requires_sign_in: discovery.requires_authorization,
    one_click:
      discovery.requires_authorization &&
      endpoints &&
      (!!discovery.registration_endpoint ||
        discovery.kortix_client === true ||
        discovery.client_id_metadata_document === true),
  };
}
