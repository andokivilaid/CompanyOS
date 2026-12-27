import { describe, expect, test } from 'bun:test';
import {
  buildOAuth2AuthorizationRequest,
  discoverOAuth2Metadata,
  exchangeOAuth2AuthorizationCode,
  pollOAuth2DeviceAuthorization,
  refreshOAuth2Token,
  revokeOAuth2Token,
  startOAuth2DeviceAuthorization,
} from './oauth2-lifecycle';

const PUBLIC_APP = {
  authorization_url: 'https://identity.example.com/authorize',
  token_url: 'https://identity.example.com/token',
  device_authorization_url: 'https://identity.example.com/device',
  revocation_url: 'https://identity.example.com/revoke',
  client_id: 'public-client',
  token_endpoint_auth_method: 'none' as const,
  scopes: ['read'],
};

describe('generic OAuth2 lifecycle protocol', () => {
  test('builds Authorization Code with state and mandatory PKCE S256', () => {
    const result = buildOAuth2AuthorizationRequest(PUBLIC_APP, {
      callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback',
      randomBytes: (length) => Buffer.alloc(length, 7),
      now: () => 1_000_000,
    });
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('public-client');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).not.toBe(result.pkceVerifier);
    expect(result.stateHash).toHaveLength(64);
    expect(result.expiresAt).toBe(1_600_000);
  });

  test('exchanges an authorization code with the PKCE verifier', async () => {
    let body = new URLSearchParams();
    const token = await exchangeOAuth2AuthorizationCode(
      PUBLIC_APP,
      {
        code: 'code-123',
        callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback',
        pkceVerifier: 'verifier-123',
      },
      {
        now: () => 1_000_000,
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          return Response.json({
            access_token: 'access-123',
            refresh_token: 'refresh-123',
            expires_in: 3600,
            scope: 'read write',
          });
        },
      },
    );
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('verifier-123');
    expect(token.refresh_token).toBe('refresh-123');
    expect(token.scopes).toEqual(['read', 'write']);
  });

  test('rotates refresh tokens and preserves the old token when omitted', async () => {
    const rotated = await refreshOAuth2Token(
      PUBLIC_APP,
      'refresh-old',
      { fetchImpl: async () => Response.json({ access_token: 'new', refresh_token: 'refresh-new' }) },
    );
    expect(rotated.refresh_token).toBe('refresh-new');
    const preserved = await refreshOAuth2Token(
      PUBLIC_APP,
      'refresh-old',
      { fetchImpl: async () => Response.json({ access_token: 'new' }) },
    );
    expect(preserved.refresh_token).toBe('refresh-old');
  });

  // A server that reads a body client_id as client_secret_post answers
  // `invalid_client: Missing client_secret` to Basic + body client_id
  // (RFC 6749 §2.3: one authentication method per request).
  test('client_secret_basic sends the client only in the Authorization header', async () => {
    let body = new URLSearchParams();
    let authorization = null as string | null; // assigned inside fetchImpl; `as` keeps TS from narrowing it to null
    await exchangeOAuth2AuthorizationCode(
      {
        ...PUBLIC_APP,
        client_id: 'confidential',
        token_endpoint_auth_method: 'client_secret_basic',
        client_secret: 'secret-123',
      },
      { code: 'code-1', callbackUrl: 'https://api.kortix.test/cb', pkceVerifier: 'v' },
      {
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          authorization = new Headers(init?.headers).get('authorization');
          return Response.json({ access_token: 'new' });
        },
      },
    );
    expect<string | null>(authorization).toBe(`Basic ${Buffer.from('confidential:secret-123').toString('base64')}`);
    expect(body.has('client_id')).toBe(false);
    expect(body.has('client_secret')).toBe(false);
  });

  test('client_secret_post and none send client_id in the form', async () => {
    for (const method of ['client_secret_post', 'none'] as const) {
      let body = new URLSearchParams();
      await refreshOAuth2Token(
        { ...PUBLIC_APP, token_endpoint_auth_method: method, client_secret: 's' },
        'refresh-old',
        {
          fetchImpl: async (_url, init) => {
            body = new URLSearchParams(String(init?.body));
            return Response.json({ access_token: 'new' });
          },
        },
      );
      expect(body.get('client_id')).toBe('public-client');
    }
  });

  test('uses client_secret_jwt without putting the secret in the form', async () => {
    let body = new URLSearchParams();
    await refreshOAuth2Token(
      {
        ...PUBLIC_APP,
        client_id: 'confidential',
        token_endpoint_auth_method: 'client_secret_jwt',
        client_secret: 'secret-123',
      },
      'refresh-old',
      {
        now: () => 1_000_000,
        randomId: () => 'jti-1',
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          return Response.json({ access_token: 'new' });
        },
      },
    );
    expect(body.has('client_secret')).toBe(false);
    expect(body.get('client_assertion_type')).toContain('jwt-bearer');
    expect(body.get('client_assertion')?.split('.')).toHaveLength(3);
  });

  test('starts and polls Device Authorization', async () => {
    const requests: URLSearchParams[] = [];
    const start = await startOAuth2DeviceAuthorization(PUBLIC_APP, {
      fetchImpl: async (_url, init) => {
        requests.push(new URLSearchParams(String(init?.body)));
        return Response.json({
          device_code: 'device-secret',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://identity.example.com/activate',
          expires_in: 900,
          interval: 5,
        });
      },
      now: () => 1_000_000,
    });
    expect(start.deviceCode).toBe('device-secret');
    expect(start.intervalSeconds).toBe(5);

    const pending = await pollOAuth2DeviceAuthorization(PUBLIC_APP, 'device-secret', {
      fetchImpl: async (_url, init) => {
        requests.push(new URLSearchParams(String(init?.body)));
        return Response.json({ error: 'authorization_pending' }, { status: 400 });
      },
    });
    expect(pending).toEqual({ status: 'pending' });
    expect(requests[1]?.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code',
    );
  });

  test('discovers bounded standard metadata', async () => {
    const metadata = await discoverOAuth2Metadata(
      'https://identity.example.com/.well-known/oauth-authorization-server',
      {
        fetchImpl: async () =>
          Response.json({
            authorization_endpoint: 'https://identity.example.com/authorize',
            token_endpoint: 'https://identity.example.com/token',
            revocation_endpoint: 'https://identity.example.com/revoke',
            device_authorization_endpoint: 'https://identity.example.com/device',
            scopes_supported: ['read'],
          }),
      },
    );
    expect(metadata.token_url).toBe('https://identity.example.com/token');
    expect(metadata.scopes).toEqual(['read']);
  });

  test('revokes a token with the configured client authentication', async () => {
    let body = new URLSearchParams();
    await revokeOAuth2Token(PUBLIC_APP, 'refresh-123', 'refresh_token', {
      fetchImpl: async (_url, init) => {
        body = new URLSearchParams(String(init?.body));
        return new Response(null, { status: 200 });
      },
    });
    expect(body.get('token')).toBe('refresh-123');
    expect(body.get('token_type_hint')).toBe('refresh_token');
  });

  test('does not expose provider error descriptions', async () => {
    await expect(
      refreshOAuth2Token(PUBLIC_APP, 'refresh-secret', {
        fetchImpl: async () =>
          Response.json(
            { error: 'invalid_grant', error_description: 'refresh-secret was rejected' },
            { status: 400 },
          ),
      }),
    ).rejects.toThrow('OAuth2 token request failed (400): invalid_grant');
  });

  // KRTX-5149: one `invalid_grant` covers an expired code, a client mismatch and
  // a PKCE mismatch. The provider's reason tells them apart, for the log only.
  test('keeps the provider reason for the log, without the credentials the request sent', async () => {
    const failure = await exchangeOAuth2AuthorizationCode(
      { ...PUBLIC_APP, token_endpoint_auth_method: 'client_secret_basic', client_secret: 'client-secret-123' },
      { code: 'code-abc123', callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback', pkceVerifier: 'code-abc123-verifier' },
      {
        fetchImpl: async () =>
          Response.json(
            {
              error: 'invalid_grant',
              error_description: `Grant not found for code-abc123 (code-abc123-verifier, client-secret-123, Basic ${Buffer.from('public-client:client-secret-123').toString('base64')})\n"x"`,
            },
            { status: 400 },
          ),
      },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      message: 'OAuth2 token request failed (400): invalid_grant',
      description: 'Grant not found for [redacted] ([redacted], [redacted], Basic [redacted])x',
    });
  });

  test('cuts each sent value once and never scans its own [redacted] again, also in a 1 MiB reason', async () => {
    const failure = await exchangeOAuth2AuthorizationCode(
      { ...PUBLIC_APP, token_params: { a: 'e', b: 'd' } },
      { code: 'code-abc123', callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback', pkceVerifier: 'verifier-123' },
      {
        fetchImpl: async () =>
          Response.json(
            { error: 'invalid_grant', error_description: `code-abc123 e d ${'x'.repeat(1_000_000)}` },
            { status: 400 },
          ),
      },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      description: `[redacted] [redacted] [redacted] ${'x'.repeat(167)}`,
    });
  });

  test('also cuts a credential the way the form body carried it', async () => {
    const failure = await exchangeOAuth2AuthorizationCode(
      { ...PUBLIC_APP, token_endpoint_auth_method: 'client_secret_post', client_secret: 'se cret/+=' },
      { code: 'co/de+1=', callbackUrl: 'https://api.kortix.test/cb', pkceVerifier: 'verifier-123' },
      {
        fetchImpl: async (_url, init) =>
          Response.json({ error: 'invalid_grant', error_description: `got ${String(init?.body)}` }, { status: 400 }),
      },
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      description:
        'got grant_type=authorization_code&code=[redacted]&redirect_uri=[redacted]&code_verifier=[redacted]&client_id=[redacted]&client_secret=[redacted]',
    });
  });
});

describe('RFC 8707 resource indicator', () => {
  test('authorization request carries the resource when configured', () => {
    const result = buildOAuth2AuthorizationRequest(
      { ...PUBLIC_APP, resource: 'https://mcp.example.com/mcp' },
      { callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback' },
    );
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.get('resource')).toBe('https://mcp.example.com/mcp');
  });

  test('authorization request omits resource when not configured', () => {
    const result = buildOAuth2AuthorizationRequest(PUBLIC_APP, {
      callbackUrl: 'https://api.kortix.test/v1/connectors/oauth2/callback',
    });
    expect(new URL(result.authorizationUrl).searchParams.has('resource')).toBe(false);
  });
});

describe('reserved OAuth parameters', () => {
  const CALLBACK = 'https://api.kortix.test/v1/connectors/oauth2/callback';

  test('application and caller extras never replace the state, PKCE challenge or callback', () => {
    const result = buildOAuth2AuthorizationRequest(
      {
        ...PUBLIC_APP,
        authorization_params: {
          state: 'attacker-state',
          redirect_uri: 'https://attacker.example/callback',
          code_challenge: 'attacker-challenge',
          code_challenge_method: 'plain',
          response_type: 'token',
          client_id: 'attacker-client',
          access_type: 'offline',
        },
      },
      { callbackUrl: CALLBACK, authorizationParams: { STATE: 'upper-case', prompt: 'consent' } },
    );
    const url = new URL(result.authorizationUrl);
    expect(url.searchParams.getAll('state')).toEqual([result.state]);
    expect(url.searchParams.getAll('redirect_uri')).toEqual([CALLBACK]);
    expect(url.searchParams.get('code_challenge')).not.toBe('attacker-challenge');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('public-client');
    expect(url.searchParams.has('STATE')).toBe(false);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
  });

  test('token_params never replace the code, verifier or callback of a code exchange', async () => {
    let body = new URLSearchParams();
    await exchangeOAuth2AuthorizationCode(
      {
        ...PUBLIC_APP,
        token_params: { code: 'attacker-code', code_verifier: 'attacker-verifier', redirect_uri: 'https://attacker.example', grant_type: 'password', tenant: 'common' },
      },
      { code: 'code-123', callbackUrl: CALLBACK, pkceVerifier: 'verifier-123' },
      {
        fetchImpl: async (_url, init) => {
          body = new URLSearchParams(String(init?.body));
          return Response.json({ access_token: 'access-123', expires_in: 3600 });
        },
      },
    );
    expect(body.get('code')).toBe('code-123');
    expect(body.get('code_verifier')).toBe('verifier-123');
    expect(body.get('redirect_uri')).toBe(CALLBACK);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('tenant')).toBe('common');
  });
});
