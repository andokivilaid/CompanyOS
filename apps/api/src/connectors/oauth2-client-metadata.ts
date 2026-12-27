import { isPrivateHostName } from '../shared/source-address-guard';
import type { AuthorizationServerMetadata } from './oauth2-lifecycle';

/** Kortix's Client ID Metadata Document: its client_id is its own URL. */
export function clientMetadataDocument(documentUrl: string, callbackUrl: string) {
  return {
    client_id: documentUrl,
    client_name: 'Kortix',
    client_uri: 'https://kortix.com',
    redirect_uris: [callbackUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/** An authorization server can fetch the document: https on a public host. */
export function clientMetadataDocumentIsFetchable(documentUrl: string): boolean {
  try {
    const url = new URL(documentUrl);
    return url.protocol === 'https:' && !isPrivateHostName(url.hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

export interface ClientMetadataDocumentEndpoints {
  authorizationUrl: string;
  tokenUrl: string;
  revocationUrl?: string;
}

/**
 * The endpoints Kortix signs in to with its document URL as the client_id, or
 * null when this server must not get that client_id: it reads no CIMD, names
 * no issuer, or an endpoint is not the issuer's.
 *
 * Every CIMD server accepts Kortix's one document URL as client_id, so the
 * servers that receive the code (token) and the token (revocation) must be the
 * consent page's owner: the consent page on the issuer's host, the others on
 * it or a subdomain of it (Vercel: vercel.com authorizes, api.vercel.com
 * issues tokens). Otherwise a hostile server could send the person to a real
 * provider's consent page and receive the code and the PKCE verifier itself.
 */
export function clientMetadataDocumentEndpoints(
  metadata: AuthorizationServerMetadata,
): ClientMetadataDocumentEndpoints | null {
  const { authorization_url: authorizationUrl, token_url: tokenUrl, revocation_url: revocationUrl } = metadata.application;
  if (!metadata.client_id_metadata_document_supported || !authorizationUrl || !tokenUrl) return null;
  const issuerHost = URL.parse(metadata.issuer ?? '')?.hostname;
  if (!issuerHost || new URL(authorizationUrl).hostname !== issuerHost) return null;
  const ownedByIssuer = (url: string) => {
    const host = new URL(url).hostname;
    return host === issuerHost || host.endsWith(`.${issuerHost}`);
  };
  if (![tokenUrl, ...(revocationUrl ? [revocationUrl] : [])].every(ownedByIssuer)) return null;
  return { authorizationUrl, tokenUrl, ...(revocationUrl ? { revocationUrl } : {}) };
}
