import type { OAuth2ApplicationInput } from '@kortix/api-contract';
import {
  createHash,
  createPrivateKey,
  createSecretKey,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { CompactSign } from 'jose';
import { safeEgressFetch } from '../shared/ssrf-guard';

const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/**
 * Parameters Kortix sets itself on an authorization request. An application's
 * `authorization_params` add provider extras (`access_type`, `prompt`) and
 * never replace these: the state and PKCE challenge bind the response to this
 * session, and `redirect_uri` is the one callback Kortix owns. `scope` and
 * `resource` stay open: an application may already set them this way.
 */
export const RESERVED_AUTHORIZATION_PARAMS: ReadonlySet<string> = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
]);

/** Parameters Kortix sets itself on a token request; `token_params` never replace them. */
export const RESERVED_TOKEN_PARAMS: ReadonlySet<string> = new Set([
  'grant_type',
  'code',
  'redirect_uri',
  'code_verifier',
  'refresh_token',
  'device_code',
  'client_id',
  'client_secret',
  'client_assertion',
  'client_assertion_type',
]);

function isReserved(reserved: ReadonlySet<string>, key: string): boolean {
  return reserved.has(key.trim().toLowerCase());
}
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface OAuth2LifecycleRuntime {
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  randomBytes?: (length: number) => Buffer;
  randomId?: () => string;
}

export interface OAuth2TokenSet {
  access_token: string;
  refresh_token?: string;
  token_type: string;
  expires_at: number;
  scopes: string[];
}

async function clientAssertion(
  application: OAuth2ApplicationInput,
  audience: string,
  runtime: OAuth2LifecycleRuntime,
): Promise<string> {
  const now = Math.floor((runtime.now?.() ?? Date.now()) / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      aud: audience,
      iss: application.client_id,
      sub: application.client_id,
      jti: runtime.randomId?.() ?? randomUUID(),
      iat: now,
      exp: now + 300,
    }),
  );
  if (application.token_endpoint_auth_method === 'client_secret_jwt') {
    return new CompactSign(payload)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .sign(createSecretKey(Buffer.from(application.client_secret ?? '')));
  }
  return new CompactSign(payload)
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .sign(createPrivateKey(application.private_key ?? ''));
}

async function applyClientAuthentication(
  application: OAuth2ApplicationInput,
  endpoint: string,
  body: URLSearchParams,
  headers: Headers,
  runtime: OAuth2LifecycleRuntime,
): Promise<void> {
  // client_secret_basic carries the client in the header only. A body
  // client_id makes some servers read the request as client_secret_post and
  // answer `invalid_client: Missing client_secret` (RFC 6749 §2.3).
  if (application.token_endpoint_auth_method !== 'client_secret_basic') {
    body.set('client_id', application.client_id);
  }
  switch (application.token_endpoint_auth_method) {
    case 'none':
      return;
    case 'client_secret_basic':
      headers.set(
        'authorization',
        `Basic ${Buffer.from(`${application.client_id}:${application.client_secret ?? ''}`).toString('base64')}`,
      );
      return;
    case 'client_secret_post':
      body.set('client_secret', application.client_secret ?? '');
      return;
    case 'client_secret_jwt':
    case 'private_key_jwt':
      body.set('client_assertion_type', ASSERTION_TYPE);
      body.set('client_assertion', await clientAssertion(application, endpoint, runtime));
  }
}

export async function providerFetch(
  url: string,
  init: RequestInit,
  runtime: OAuth2LifecycleRuntime,
): Promise<Response> {
  if (runtime.fetchImpl) return runtime.fetchImpl(url, init);
  return safeEgressFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(10_000) });
}

export async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > MAX_RESPONSE_BYTES) throw new Error('OAuth2 provider response is too large');
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
    throw new Error('OAuth2 provider response is too large');
  }
  if (!text) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function safeError(payload: Record<string, unknown>): string {
  return typeof payload.error === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(payload.error)
    ? payload.error
    : 'provider_error';
}

/**
 * A token request the provider refused. The message names only the RFC 6749
 * error code: callers match it and show it. `description` is the provider's
 * `error_description`, for the log only: one `invalid_grant` covers an expired
 * code, a client mismatch and a PKCE mismatch. Every credential the request
 * sent is cut out of it first, because a provider can echo one back.
 */
export class OAuth2TokenRequestError extends Error {
  readonly description?: string;

  constructor(status: number, payload: Record<string, unknown>, sent: readonly string[]) {
    super(`OAuth2 token request failed (${status}): ${safeError(payload)}`);
    if (typeof payload.error_description !== 'string') return;
    // RFC 6749 §5.2: printable ASCII without `"` and `\`. Both sides are cut
    // the same way, so a stripped character never hides a sent value.
    const printable = (value: string) => value.replace(/[^\x20\x21\x23-\x5B\x5D-\x7E]/g, '');
    const text = printable(payload.error_description);
    // Each value as sent and as the form body carried it (`a b/c` is `a+b%2Fc`).
    // Longest first: a value that contains another is cut out whole.
    const values = sent
      .flatMap((value) => [value, new URLSearchParams({ value }).toString().slice('value='.length)])
      .map(printable)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    // One pass over at most 200 kept characters: a `[redacted]` is never
    // scanned again, and a 1 MiB reason costs what a short one does.
    let description = '';
    for (let at = 0; at < text.length && description.length < 200; ) {
      const value = values.find((candidate) => text.startsWith(candidate, at));
      description += value ? '[redacted]' : text[at];
      at += value ? value.length : 1;
    }
    this.description = description.slice(0, 200) || undefined;
  }
}

function endpoint(application: OAuth2ApplicationInput, key: keyof OAuth2ApplicationInput): string {
  const value = application[key];
  if (typeof value !== 'string' || !value.startsWith('https://')) {
    throw new Error(`OAuth2 ${String(key)} is not configured`);
  }
  return value;
}

function tokenSet(
  payload: Record<string, unknown>,
  application: OAuth2ApplicationInput,
  now: number,
  priorRefreshToken?: string,
): OAuth2TokenSet {
  if (typeof payload.access_token !== 'string' || !payload.access_token) {
    throw new Error('OAuth2 token response has no access_token');
  }
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
      ? Math.max(0, payload.expires_in)
      : 300;
  return {
    access_token: payload.access_token,
    ...(typeof payload.refresh_token === 'string' && payload.refresh_token
      ? { refresh_token: payload.refresh_token }
      : priorRefreshToken
        ? { refresh_token: priorRefreshToken }
        : {}),
    token_type: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer',
    expires_at: now + expiresIn * 1000,
    scopes:
      typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter(Boolean)
        : (application.scopes ?? []),
  };
}

async function tokenRequest(
  application: OAuth2ApplicationInput,
  body: URLSearchParams,
  runtime: OAuth2LifecycleRuntime,
  priorRefreshToken?: string,
): Promise<OAuth2TokenSet> {
  const tokenUrl = endpoint(application, 'token_url');
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  await applyClientAuthentication(application, tokenUrl, body, headers, runtime);
  for (const [key, value] of Object.entries(application.token_params ?? {})) {
    if (!isReserved(RESERVED_TOKEN_PARAMS, key)) body.set(key, value);
  }
  if (application.resource) body.set('resource', application.resource);
  if (application.audience) body.set('audience', application.audience);
  const response = await providerFetch(
    tokenUrl,
    { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) },
    runtime,
  );
  const payload = await boundedJson(response);
  if (!response.ok) {
    const sent = [...body].filter(([key]) => key !== 'grant_type' && key !== 'scope').map(([, value]) => value);
    // The header's credential (`Basic <base64>`) is sent too: cut it out the same way.
    const authorization = headers.get('authorization')?.replace(/^\S+\s+/, '') ?? '';
    throw new OAuth2TokenRequestError(response.status, payload, [...sent, authorization, application.client_secret ?? '']);
  }
  return tokenSet(payload, application, runtime.now?.() ?? Date.now(), priorRefreshToken);
}

export function buildOAuth2AuthorizationRequest(
  application: OAuth2ApplicationInput,
  input: {
    callbackUrl: string;
    scopes?: string[];
    authorizationParams?: Record<string, string>;
    now?: () => number;
    randomBytes?: (length: number) => Buffer;
  },
): {
  authorizationUrl: string;
  state: string;
  stateHash: string;
  pkceVerifier: string;
  expiresAt: number;
} {
  const authorizationUrl = endpoint(application, 'authorization_url');
  const bytes = input.randomBytes ?? randomBytes;
  const state = bytes(32).toString('base64url');
  const pkceVerifier = bytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(pkceVerifier).digest('base64url');
  const url = new URL(authorizationUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', application.client_id);
  url.searchParams.set('redirect_uri', input.callbackUrl);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  const scopes = input.scopes ?? application.scopes;
  if (scopes?.length) url.searchParams.set('scope', scopes.join(' '));
  // RFC 8707: bind the grant to the protected resource. MCP requires it on the
  // authorization request as well as on every token request.
  if (application.resource) url.searchParams.set('resource', application.resource);
  for (const [key, value] of Object.entries({ ...application.authorization_params, ...input.authorizationParams })) {
    if (!isReserved(RESERVED_AUTHORIZATION_PARAMS, key)) url.searchParams.set(key, value);
  }
  return {
    authorizationUrl: url.href,
    state,
    stateHash: createHash('sha256').update(state).digest('hex'),
    pkceVerifier,
    expiresAt: (input.now?.() ?? Date.now()) + 10 * 60_000,
  };
}

export async function exchangeOAuth2AuthorizationCode(
  application: OAuth2ApplicationInput,
  input: { code: string; callbackUrl: string; pkceVerifier: string },
  runtime: OAuth2LifecycleRuntime = {},
): Promise<OAuth2TokenSet> {
  return tokenRequest(
    application,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.callbackUrl,
      code_verifier: input.pkceVerifier,
    }),
    runtime,
  );
}

export async function refreshOAuth2Token(
  application: OAuth2ApplicationInput,
  refreshToken: string,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<OAuth2TokenSet> {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
  if (application.scopes?.length) body.set('scope', application.scopes.join(' '));
  return tokenRequest(application, body, runtime, refreshToken);
}

export async function startOAuth2DeviceAuthorization(
  application: OAuth2ApplicationInput,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<{
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  intervalSeconds: number;
}> {
  const deviceUrl = endpoint(application, 'device_authorization_url');
  const body = new URLSearchParams();
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  await applyClientAuthentication(application, deviceUrl, body, headers, runtime);
  if (application.scopes?.length) body.set('scope', application.scopes.join(' '));
  const response = await providerFetch(deviceUrl, { method: 'POST', headers, body }, runtime);
  const payload = await boundedJson(response);
  if (!response.ok) {
    throw new Error(
      `OAuth2 device authorization failed (${response.status}): ${safeError(payload)}`,
    );
  }
  if (
    typeof payload.device_code !== 'string' ||
    typeof payload.user_code !== 'string' ||
    typeof payload.verification_uri !== 'string'
  ) {
    throw new Error('OAuth2 device response is incomplete');
  }
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
      ? Math.max(1, payload.expires_in)
      : 600;
  const interval =
    typeof payload.interval === 'number' && Number.isFinite(payload.interval)
      ? Math.max(1, Math.min(300, payload.interval))
      : 5;
  return {
    deviceCode: payload.device_code,
    userCode: payload.user_code,
    verificationUri: payload.verification_uri,
    ...(typeof payload.verification_uri_complete === 'string'
      ? { verificationUriComplete: payload.verification_uri_complete }
      : {}),
    expiresAt: (runtime.now?.() ?? Date.now()) + expiresIn * 1000,
    intervalSeconds: interval,
  };
}

export async function pollOAuth2DeviceAuthorization(
  application: OAuth2ApplicationInput,
  deviceCode: string,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'active'; token: OAuth2TokenSet }
> {
  const tokenUrl = endpoint(application, 'token_url');
  const body = new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: deviceCode });
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  await applyClientAuthentication(application, tokenUrl, body, headers, runtime);
  const response = await providerFetch(tokenUrl, { method: 'POST', headers, body }, runtime);
  const payload = await boundedJson(response);
  if (response.ok) {
    return {
      status: 'active',
      token: tokenSet(payload, application, runtime.now?.() ?? Date.now()),
    };
  }
  const error = safeError(payload);
  if (error === 'authorization_pending') return { status: 'pending' };
  if (error === 'slow_down') return { status: 'slow_down' };
  if (error === 'expired_token') return { status: 'expired' };
  if (error === 'access_denied') return { status: 'denied' };
  throw new Error(`OAuth2 token request failed (${response.status}): ${error}`);
}

export async function revokeOAuth2Token(
  application: OAuth2ApplicationInput,
  token: string,
  tokenTypeHint: 'access_token' | 'refresh_token',
  runtime: OAuth2LifecycleRuntime = {},
): Promise<void> {
  const revocationUrl = endpoint(application, 'revocation_url');
  const body = new URLSearchParams({ token, token_type_hint: tokenTypeHint });
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  await applyClientAuthentication(application, revocationUrl, body, headers, runtime);
  const response = await providerFetch(revocationUrl, { method: 'POST', headers, body }, runtime);
  if (!response.ok) {
    const payload = await boundedJson(response);
    throw new Error(`OAuth2 revocation failed (${response.status}): ${safeError(payload)}`);
  }
}

export function httpsMetadataUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

export interface AuthorizationServerMetadata {
  issuer?: string;
  application: Partial<OAuth2ApplicationInput>;
  registration_endpoint?: string;
  /** The server takes a CIMD URL as the client_id (no registration). */
  client_id_metadata_document_supported?: boolean;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
  scopes_supported?: string[];
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined;
}

/**
 * Fetch and normalize RFC 8414 / OIDC discovery metadata. Throws when the
 * document is unreachable or carries no usable token endpoint.
 */
export async function fetchAuthorizationServerMetadata(
  discoveryUrl: string,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<AuthorizationServerMetadata> {
  const response = await providerFetch(
    discoveryUrl,
    { method: 'GET', headers: { accept: 'application/json' } },
    runtime,
  );
  const payload = await boundedJson(response);
  if (!response.ok) {
    throw new Error(`OAuth2 discovery failed (${response.status}): ${safeError(payload)}`);
  }
  const scopes = stringList(payload.scopes_supported);
  return {
    ...(typeof payload.issuer === 'string' ? { issuer: payload.issuer } : {}),
    application: {
      discovery_url: discoveryUrl,
      authorization_url: httpsMetadataUrl(payload.authorization_endpoint),
      token_url: httpsMetadataUrl(payload.token_endpoint),
      device_authorization_url: httpsMetadataUrl(payload.device_authorization_endpoint),
      revocation_url: httpsMetadataUrl(payload.revocation_endpoint),
      scopes,
    },
    registration_endpoint: httpsMetadataUrl(payload.registration_endpoint),
    ...(payload.client_id_metadata_document_supported === true
      ? { client_id_metadata_document_supported: true }
      : {}),
    token_endpoint_auth_methods_supported: stringList(
      payload.token_endpoint_auth_methods_supported,
    ),
    code_challenge_methods_supported: stringList(payload.code_challenge_methods_supported),
    scopes_supported: scopes,
  };
}

export async function discoverOAuth2Metadata(
  discoveryUrl: string,
  runtime: OAuth2LifecycleRuntime = {},
): Promise<Partial<OAuth2ApplicationInput>> {
  return (await fetchAuthorizationServerMetadata(discoveryUrl, runtime)).application;
}
