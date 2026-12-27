/**
 * RFC 7591 dynamic client registration. Kortix registers itself as an OAuth2
 * client with a third-party authorization server so the user never has to
 * create an app, copy a client_id, or paste a secret. Registration happens
 * once per connection; the issued client lives (encrypted) in the
 * connection's OAuth2 application.
 */
import type { OAuth2TokenEndpointAuthMethod } from '@kortix/api-contract';
import { HTTPException } from 'hono/http-exception';
import { oauth2ApplicationTypeFor } from './oauth2-issuer';
import {
  type OAuth2LifecycleRuntime,
  boundedJson,
  httpsMetadataUrl,
  providerFetch,
  safeError,
} from './oauth2-lifecycle';

export const KORTIX_OAUTH2_CLIENT_NAME = 'Kortix';
export const KORTIX_OAUTH2_CLIENT_URI = 'https://kortix.com';

/** Confidential first — Kortix is a server and can keep a secret — then public. */
const AUTH_METHOD_PREFERENCE: OAuth2TokenEndpointAuthMethod[] = [
  'client_secret_basic',
  'client_secret_post',
  'none',
];

export function selectTokenEndpointAuthMethod(
  supported: string[] | undefined,
): OAuth2TokenEndpointAuthMethod {
  // RFC 8414 §2: absent means client_secret_basic.
  if (!supported) return 'client_secret_basic';
  return AUTH_METHOD_PREFERENCE.find((method) => supported.includes(method)) ?? 'none';
}

/**
 * The server said no to Kortix (Vercel registers only clients it reviewed),
 * so a caller may try a way in that needs no registration. 408 and 429 are
 * transient, and a 5xx is the server failing: neither is a refusal.
 */
export function isRegistrationRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** The authorization server refused the registration (`isRegistrationRefusal`). */
export class OAuth2RegistrationRefusedError extends HTTPException {
  /** The server's answer, `<status>: <error>`, e.g. `400: invalid_redirect_uri`. */
  readonly reason: string;
  constructor(serverStatus: number, serverError: string) {
    super(400, { message: `The authorization server refused the OAuth2 client registration (${serverStatus}): ${serverError}` });
    this.reason = `${serverStatus}: ${serverError}`;
  }
}

export interface RegisteredOAuth2Client {
  client_id: string;
  client_secret?: string;
  token_endpoint_auth_method: OAuth2TokenEndpointAuthMethod;
  registration_access_token?: string;
  registration_client_uri?: string;
}

function isSupportedAuthMethod(value: unknown): value is OAuth2TokenEndpointAuthMethod {
  return AUTH_METHOD_PREFERENCE.includes(value as OAuth2TokenEndpointAuthMethod);
}

export async function registerOAuth2Client(
  input: {
    registrationEndpoint: string;
    redirectUri: string;
    scopes?: string[];
    tokenEndpointAuthMethodsSupported?: string[];
    clientName?: string;
  },
  runtime: OAuth2LifecycleRuntime = {},
): Promise<RegisteredOAuth2Client> {
  const requested = selectTokenEndpointAuthMethod(input.tokenEndpointAuthMethodsSupported);
  const issued = await postRegistration(input, requested, runtime);
  if (issued.token_endpoint_auth_method === 'none' || issued.client_secret) return issued;
  // A confidential method with no secret: the server cannot check the client,
  // so it is a public one. Seen when the metadata omits
  // `token_endpoint_auth_methods_supported` (RFC 8414 default: a secret) and the
  // server echoes the requested method without issuing a secret. Register again
  // as a public client so the server records the method Kortix will use. PKCE
  // (S256, always sent) protects the code. A server that refuses the second
  // registration keeps the first client, used as a public client.
  const publicClient = await postRegistration(input, 'none', runtime).catch(() => null);
  if (publicClient?.client_secret) return publicClient;
  return { ...(publicClient ?? issued), token_endpoint_auth_method: 'none' };
}

async function postRegistration(
  input: Parameters<typeof registerOAuth2Client>[0],
  requested: OAuth2TokenEndpointAuthMethod,
  runtime: OAuth2LifecycleRuntime,
): Promise<RegisteredOAuth2Client> {
  const body = {
    client_name: input.clientName?.trim() || KORTIX_OAUTH2_CLIENT_NAME,
    client_uri: KORTIX_OAUTH2_CLIENT_URI,
    redirect_uris: [input.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    // SEP-837: without this an OIDC-based server rejects a loopback redirect
    // URI, which is exactly the self-hosted Kortix case.
    application_type: oauth2ApplicationTypeFor(input.redirectUri),
    token_endpoint_auth_method: requested,
    ...(input.scopes?.length ? { scope: input.scopes.join(' ') } : {}),
  };
  const response = await providerFetch(
    input.registrationEndpoint,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    },
    runtime,
  );
  const payload = await boundedJson(response);
  if (response.status !== 200 && response.status !== 201) {
    // The authorization server of the connection the user configured refused
    // the registration (RFC 7591 `invalid_client_metadata`, KRTX-4709) or is
    // failing: a property of that server, not a Kortix defect. Answer it as a
    // typed 400 — the reason rides in the message — instead of an unhandled
    // Error that 500s the connect flow and pages (handleHttpException captures
    // every HTTPException ≥ 500 to Sentry, so the status stays 4xx here; the
    // discovery path answers the same class of failure with a 400).
    const refused = new OAuth2RegistrationRefusedError(response.status, safeError(payload));
    throw isRegistrationRefusal(response.status) ? refused : new HTTPException(400, { message: refused.message });
  }
  if (typeof payload.client_id !== 'string' || !payload.client_id.trim()) {
    throw new HTTPException(400, {
      message: 'The authorization server registration response has no client_id',
    });
  }
  const issuedMethod = isSupportedAuthMethod(payload.token_endpoint_auth_method)
    ? payload.token_endpoint_auth_method
    : requested;
  const clientSecret =
    typeof payload.client_secret === 'string' && payload.client_secret
      ? payload.client_secret
      : undefined;
  return {
    client_id: payload.client_id.trim(),
    ...(issuedMethod !== 'none' && clientSecret ? { client_secret: clientSecret } : {}),
    token_endpoint_auth_method: issuedMethod,
    ...(typeof payload.registration_access_token === 'string' && payload.registration_access_token
      ? { registration_access_token: payload.registration_access_token }
      : {}),
    ...(httpsMetadataUrl(payload.registration_client_uri)
      ? { registration_client_uri: httpsMetadataUrl(payload.registration_client_uri) }
      : {}),
  };
}
