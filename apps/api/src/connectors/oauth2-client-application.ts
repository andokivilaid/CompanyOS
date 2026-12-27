/**
 * The OAuth2 application a connection signs in with when its authorization
 * server publishes an RFC 7591 registration endpoint:
 *
 *   1. RFC 7591: register Kortix; the issued client.
 *   2. Refused (a 4xx), and the server reads Client ID Metadata Documents
 *      (Vercel): Kortix's document URL as a public client, no registration.
 *
 * A vendor that registers only clients it approved (Figma) is refused before
 * any request. A server with no registration endpoint is `oauth2-store.ts`'s
 * case: a catalogue app's Kortix client (it reads the connection from the
 * database), else `clientMetadataDocumentApplication` with no endpoint (tldraw).
 */
import type { OAuth2ApplicationInput, OAuth2ClientRegistrationInput } from '@kortix/api-contract';
import { HTTPException } from 'hono/http-exception';
import type { NativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocumentEndpoints, clientMetadataDocumentIsFetchable } from './oauth2-client-metadata';
import { issuerSharesResourceSite } from './oauth2-issuer-site';
import { closedRegistrationMessage, closedRegistrationVendor } from './oauth2-closed-registration';
import { type OAuth2LifecycleRuntime, fetchAuthorizationServerMetadata } from './oauth2-lifecycle';
import { OAuth2RegistrationRefusedError, registerOAuth2Client } from './oauth2-registration';

export async function dynamicClientApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string,
  urls: NativeOAuth2ClientUrls,
  runtime: OAuth2LifecycleRuntime = {},
  /** The MCP server the connection stores; the CIMD fallback requires its site. */
  resourceUrl?: string,
): Promise<OAuth2ApplicationInput> {
  const closedVendor = closedRegistrationVendor(registrationEndpoint);
  if (closedVendor) throw new HTTPException(400, { message: closedRegistrationMessage(closedVendor) });
  try {
    return await registeredApplication(registration, registrationEndpoint, urls, runtime);
  } catch (error) {
    if (!(error instanceof OAuth2RegistrationRefusedError)) throw error;
    const document = await clientMetadataDocumentApplication(
      registration,
      registrationEndpoint,
      urls.clientMetadataUrl,
      runtime,
      resourceUrl,
    );
    if (document) return document;
    const message = `The authorization server ${new URL(registrationEndpoint).hostname} refused to register Kortix as an OAuth client (${error.reason}). Connect with an API token instead.`;
    throw new HTTPException(400, {
      message,
      res: Response.json({ code: 'oauth_client_registration_refused', error: message }, { status: 400 }),
    });
  }
}

/** RFC 7591: register Kortix at the endpoint; the issued client as an application. */
async function registeredApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string,
  urls: NativeOAuth2ClientUrls,
  runtime: OAuth2LifecycleRuntime,
): Promise<OAuth2ApplicationInput> {
  const issued = await registerOAuth2Client(
    {
      registrationEndpoint,
      redirectUri: urls.callbackUrl,
      scopes: registration.scopes,
      tokenEndpointAuthMethodsSupported: registration.token_endpoint_auth_methods_supported,
      clientName: registration.client_name,
    },
    runtime,
  );
  // Every CIMD server accepts this client_id. From a registration endpoint it
  // would let that server pair a real provider's consent page with its own
  // token endpoint, which then receives the code and the PKCE verifier.
  if (issued.client_id.trim() === urls.clientMetadataUrl) {
    throw new HTTPException(400, {
      message: "The authorization server issued Kortix's own client ID; Kortix signs in to it only with its own client.",
    });
  }
  return {
    ...(registration.issuer ? { issuer: registration.issuer } : {}),
    ...(registration.discovery_url ? { discovery_url: registration.discovery_url } : {}),
    ...(registration.authorization_url ? { authorization_url: registration.authorization_url } : {}),
    ...(registration.token_url ? { token_url: registration.token_url } : {}),
    ...(registration.device_authorization_url ? { device_authorization_url: registration.device_authorization_url } : {}),
    ...(registration.revocation_url ? { revocation_url: registration.revocation_url } : {}),
    client_id: issued.client_id,
    token_endpoint_auth_method: issued.token_endpoint_auth_method,
    ...(issued.client_secret ? { client_secret: issued.client_secret } : {}),
    ...(registration.scopes?.length ? { scopes: registration.scopes } : {}),
    ...(registration.resource ? { resource: registration.resource } : {}),
    ...(registration.audience ? { audience: registration.audience } : {}),
    ...(issued.registration_client_uri ? { registration_client_uri: issued.registration_client_uri } : {}),
    ...(issued.registration_access_token ? { registration_access_token: issued.registration_access_token } : {}),
  };
}

/**
 * Kortix's Client ID Metadata Document as a public client (CIMD), or null.
 * The authorization server's own metadata, fetched here, must read CIMD, own
 * the endpoints that receive the code and the token
 * (`clientMetadataDocumentEndpoints`), and name the issuer discovery resolved;
 * the request's word is not enough. With a `registrationEndpoint` (the one
 * that refused Kortix) the metadata must name that endpoint. Without one the
 * metadata must name none (tldraw): a server that registers Kortix keeps
 * registration as its path. On both paths the issuer must sit on the site
 * of `resourceUrl`, the MCP server the connection stores. Null too when no
 * server can fetch the document (an http or private-host API).
 */
export async function clientMetadataDocumentApplication(
  registration: OAuth2ClientRegistrationInput,
  registrationEndpoint: string | undefined,
  clientMetadataUrl: string,
  runtime: OAuth2LifecycleRuntime = {},
  resourceUrl?: string,
): Promise<OAuth2ApplicationInput | null> {
  if (!clientMetadataDocumentIsFetchable(clientMetadataUrl) || !registration.discovery_url) return null;
  const metadata = await fetchAuthorizationServerMetadata(registration.discovery_url, runtime).catch(() => null);
  const endpoints = metadata ? clientMetadataDocumentEndpoints(metadata) : null;
  if (!metadata || !endpoints) return null;
  if (metadata.registration_endpoint !== registrationEndpoint) return null;
  if (!issuerSharesResourceSite(metadata.issuer, resourceUrl)) return null;
  if (registration.issuer && metadata.issuer !== registration.issuer) return null;
  const { authorizationUrl, tokenUrl, revocationUrl } = endpoints;
  return {
    ...(metadata.issuer ? { issuer: metadata.issuer } : {}),
    discovery_url: registration.discovery_url,
    authorization_url: authorizationUrl,
    token_url: tokenUrl,
    ...(revocationUrl ? { revocation_url: revocationUrl } : {}),
    client_id: clientMetadataUrl,
    token_endpoint_auth_method: 'none',
    ...(registration.scopes?.length ? { scopes: registration.scopes } : {}),
    ...(registration.resource ? { resource: registration.resource } : {}),
    ...(registration.audience ? { audience: registration.audience } : {}),
  };
}
