import { describe, expect, test } from 'bun:test';
import { HTTPException } from 'hono/http-exception';
import {
  OAuth2RegistrationRefusedError,
  registerOAuth2Client,
  selectTokenEndpointAuthMethod,
} from './oauth2-registration';

describe('selectTokenEndpointAuthMethod', () => {
  test('prefers a confidential client when the server allows one', () => {
    expect(selectTokenEndpointAuthMethod(['client_secret_post', 'client_secret_basic', 'none'])).toBe(
      'client_secret_basic',
    );
    expect(selectTokenEndpointAuthMethod(['client_secret_post', 'none'])).toBe('client_secret_post');
    expect(selectTokenEndpointAuthMethod(['none'])).toBe('none');
  });
  test('RFC 8414 default when the server does not say', () => {
    expect(selectTokenEndpointAuthMethod(undefined)).toBe('client_secret_basic');
  });
  test('falls back to none when nothing Kortix supports is offered', () => {
    expect(selectTokenEndpointAuthMethod(['tls_client_auth'])).toBe('none');
  });
});

describe('registerOAuth2Client — RFC 7591 dynamic client registration', () => {
  test('posts a standard registration and returns the issued client', async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    const result = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
        scopes: ['openid', 'offline_access', 'mcp:execute'],
        tokenEndpointAuthMethodsSupported: ['client_secret_post', 'client_secret_basic', 'none'],
      },
      {
        fetchImpl: async (url, init) => {
          seen = { url: String(url), init };
          return new Response(
            JSON.stringify({
              client_id: 'issued-client',
              client_secret: 'issued-secret',
              client_secret_expires_at: 0,
              token_endpoint_auth_method: 'client_secret_basic',
              redirect_uris: ['https://api.kortix.com/v1/connectors/oauth2/callback'],
              registration_access_token: 'reg-token',
              registration_client_uri: 'https://authn.example.com/oauth2/register/issued-client',
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    );
    expect(seen!.url).toBe('https://api.example.com/oauth/register');
    expect(seen!.init?.method).toBe('POST');
    const body = JSON.parse(String(seen!.init?.body));
    expect(body).toEqual({
      client_name: 'Kortix',
      client_uri: 'https://kortix.com',
      redirect_uris: ['https://api.kortix.com/v1/connectors/oauth2/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      application_type: 'web',
      token_endpoint_auth_method: 'client_secret_basic',
      scope: 'openid offline_access mcp:execute',
    });
    expect(result).toEqual({
      client_id: 'issued-client',
      client_secret: 'issued-secret',
      token_endpoint_auth_method: 'client_secret_basic',
      registration_access_token: 'reg-token',
      registration_client_uri: 'https://authn.example.com/oauth2/register/issued-client',
    });
  });

  test('a loopback callback registers as a native client (SEP-837)', async () => {
    let body: Record<string, unknown> = {};
    await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        // A self-hosted Kortix on loopback. Registered as `web`, an
        // OIDC-based server rejects the redirect URI outright.
        redirectUri: 'http://localhost:8008/v1/connectors/oauth2/callback',
      },
      {
        fetchImpl: async (_url, init) => {
          body = JSON.parse(String(init?.body));
          return Response.json({ client_id: 'x', client_secret: 'y' });
        },
      },
    );
    expect(body.application_type).toBe('native');
  });

  test('accepts HTTP 200 and a public client (no secret, method none)', async () => {
    const result = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
        tokenEndpointAuthMethodsSupported: ['none'],
      },
      {
        fetchImpl: async () =>
          Response.json({ client_id: 'public-client', token_endpoint_auth_method: 'none' }),
      },
    );
    expect(result).toEqual({ client_id: 'public-client', token_endpoint_auth_method: 'none' });
  });

  test('a secret method issued without a secret registers again as a public client', async () => {
    const requested: string[] = [];
    const result = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
      },
      {
        fetchImpl: async (_url, init) => {
          const method = JSON.parse(String(init?.body)).token_endpoint_auth_method as string;
          requested.push(method);
          // The server echoes the requested method and never issues a secret.
          return Response.json({ client_id: `client-${requested.length}`, token_endpoint_auth_method: method });
        },
      },
    );
    expect(requested).toEqual(['client_secret_basic', 'none']);
    expect(result).toEqual({ client_id: 'client-2', token_endpoint_auth_method: 'none' });
  });

  test('a refused second registration keeps the first client as a public client', async () => {
    let calls = 0;
    const result = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
      },
      {
        fetchImpl: async () => {
          calls += 1;
          return calls === 1
            ? Response.json({ client_id: 'first', token_endpoint_auth_method: 'client_secret_post' })
            : Response.json({ error: 'invalid_client_metadata' }, { status: 400 });
        },
      },
    );
    expect(calls).toBe(2);
    expect(result).toEqual({ client_id: 'first', token_endpoint_auth_method: 'none' });
  });

  test('omits scope when none are requested and surfaces the provider error code', async () => {
    let body: Record<string, unknown> = {};
    await expect(
      registerOAuth2Client(
        {
          registrationEndpoint: 'https://api.example.com/oauth/register',
          redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
        },
        {
          fetchImpl: async (_url, init) => {
            body = JSON.parse(String(init?.body));
            return Response.json(
              { error: 'invalid_redirect_uri', error_description: 'nope <script>' },
              { status: 400 },
            );
          },
        },
      ),
    ).rejects.toThrow('invalid_redirect_uri');
    expect('scope' in body).toBe(false);
  });

  test('a provider that refuses the registration is a typed 400, not a server error (KRTX-4709)', async () => {
    // The prod failure: the server advertises a registration_endpoint but its
    // registration endpoint rejects the RFC 7591 request. That is a property of
    // the server the user configured — the connect flow must answer it as a
    // typed 400 (hono ignores HTTPException for Sentry), not an unhandled 500.
    const error = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
      },
      {
        fetchImpl: async () =>
          Response.json({ error: 'invalid_client_metadata' }, { status: 400 }),
      },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HTTPException);
    expect((error as HTTPException).status).toBe(400);
    expect((error as Error).message).toContain('invalid_client_metadata');
  });

  test('a provider registration outage keeps the upstream status in the message, answered as a typed 400', async () => {
    const error = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
      },
      { fetchImpl: async () => new Response('boom', { status: 502 }) },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HTTPException);
    // 400, not 502: handleHttpException captures any 5xx HTTPException to
    // Sentry, which would re-create the paging pattern this fix removes.
    expect((error as HTTPException).status).toBe(400);
    expect((error as Error).message).toContain('502');
  });

  test('a 200 response with no client_id is a typed 400 naming the defect', async () => {
    const error = await registerOAuth2Client(
      {
        registrationEndpoint: 'https://api.example.com/oauth/register',
        redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback',
      },
      { fetchImpl: async () => Response.json({}) },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HTTPException);
    expect((error as HTTPException).status).toBe(400);
    expect((error as Error).message).toContain('client_id');
  });
});

describe('registerOAuth2Client — a refused registration', () => {
  test('a 4xx refusal is typed so a caller can try CIMD; a 5xx, 408 or 429 is not', async () => {
    const refusal = (status: number) =>
      registerOAuth2Client(
        { registrationEndpoint: 'https://auth.example.test/register', redirectUri: 'https://api.kortix.com/v1/connectors/oauth2/callback' },
        { fetchImpl: async () => Response.json({ error: 'invalid_redirect_uri' }, { status }) },
      ).catch((e: unknown) => e);
    const refused = await refusal(400);
    expect(refused).toBeInstanceOf(OAuth2RegistrationRefusedError);
    expect((refused as HTTPException).message).toBe(
      'The authorization server refused the OAuth2 client registration (400): invalid_redirect_uri',
    );
    for (const status of [503, 429, 408]) {
      const failing = await refusal(status);
      expect(failing).toBeInstanceOf(HTTPException);
      expect(failing).not.toBeInstanceOf(OAuth2RegistrationRefusedError);
    }
  });
});
