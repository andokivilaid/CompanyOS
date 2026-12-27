import { describe, expect, test } from 'bun:test';
import { discoverProtectedResourceOAuth2, mcpSignInCheck } from './oauth2-resource-discovery';

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

function mockFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const route = routes[url];
    if (!route) return new Response('not found', { status: 404 });
    return route(url, init);
  };
  return { fetchImpl, calls };
}

const AS_METADATA = {
  issuer: 'https://authn.example.com/',
  authorization_endpoint: 'https://authn.example.com/oauth2/auth',
  token_endpoint: 'https://authn.example.com/oauth2/token',
  device_authorization_endpoint: 'https://authn.example.com/oauth2/device/auth',
  revocation_endpoint: 'https://authn.example.com/oauth2/revoke',
  registration_endpoint: 'https://api.example.com/oauth/register',
  scopes_supported: ['openid', 'offline_access', 'mcp:execute', 'meeting:read'],
  token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
  code_challenge_methods_supported: ['plain', 'S256'],
};

const PRM = {
  resource: 'https://api.example.com/mcp',
  resource_name: 'Example MCP Server',
  authorization_servers: ['https://authn.example.com/'],
  scopes_supported: ['openid', 'offline_access', 'mcp:execute'],
  bearer_methods_supported: ['header'],
};

const unauthorized = (extra = '') =>
  new Response(JSON.stringify({ error: 'invalid_token' }), {
    status: 401,
    headers: {
      'www-authenticate': `Bearer error="invalid_token", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"${extra}`,
    },
  });

describe('discoverProtectedResourceOAuth2 — MCP authorization discovery chain', () => {
  test('401 → resource_metadata → PRM → AS metadata → registration endpoint', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.example.com/mcp': () => unauthorized(),
      'https://api.example.com/.well-known/oauth-protected-resource/mcp': () => Response.json(PRM),
      'https://authn.example.com/.well-known/oauth-authorization-server': () =>
        Response.json(AS_METADATA),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(result.requires_authorization).toBe(true);
    expect(result.resource).toBe('https://api.example.com/mcp');
    expect(result.resource_name).toBe('Example MCP Server');
    expect(result.protected_resource_metadata_url).toBe(
      'https://api.example.com/.well-known/oauth-protected-resource/mcp',
    );
    expect(result.authorization_server).toBe('https://authn.example.com/');
    expect(result.metadata).toEqual({
      discovery_url: 'https://authn.example.com/.well-known/oauth-authorization-server',
      authorization_url: 'https://authn.example.com/oauth2/auth',
      token_url: 'https://authn.example.com/oauth2/token',
      device_authorization_url: 'https://authn.example.com/oauth2/device/auth',
      revocation_url: 'https://authn.example.com/oauth2/revoke',
      scopes: ['openid', 'offline_access', 'mcp:execute', 'meeting:read'],
      resource: 'https://api.example.com/mcp',
    });
    expect(result.registration_endpoint).toBe('https://api.example.com/oauth/register');
    // PRM scopes win over the AS-wide list: they are what this resource accepts.
    expect(result.scopes).toEqual(['openid', 'offline_access', 'mcp:execute']);
    expect(result.token_endpoint_auth_methods_supported).toEqual([
      'client_secret_post',
      'client_secret_basic',
      'none',
    ]);
    expect(result.code_challenge_methods_supported).toEqual(['plain', 'S256']);
    expect(result.warnings).toEqual([]);
    // The probe is a real MCP request so the server answers with its challenge.
    expect(calls[0]).toBe('POST https://api.example.com/mcp');
  });

  test('WWW-Authenticate scope narrows the scopes to request', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.example.com/mcp': () => unauthorized(', scope="mcp:execute offline_access"'),
      'https://api.example.com/.well-known/oauth-protected-resource/mcp': () => Response.json(PRM),
      'https://authn.example.com/.well-known/oauth-authorization-server': () =>
        Response.json(AS_METADATA),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(result.scopes).toEqual(['mcp:execute', 'offline_access']);
  });

  test('no resource_metadata hint → well-known PRM with path, then root', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.example.com/mcp': () =>
        new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } }),
      'https://api.example.com/.well-known/oauth-protected-resource': () => Response.json(PRM),
      'https://authn.example.com/.well-known/oauth-authorization-server': () =>
        Response.json(AS_METADATA),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(calls).toContain('GET https://api.example.com/.well-known/oauth-protected-resource/mcp');
    expect(result.protected_resource_metadata_url).toBe(
      'https://api.example.com/.well-known/oauth-protected-resource',
    );
    expect(result.authorization_server).toBe('https://authn.example.com/');
  });

  test('issuer with a path tries RFC 8414 path insertion, then OIDC forms', async () => {
    const issuer = 'https://login.example.com/tenant-a';
    const { fetchImpl, calls } = mockFetch({
      'https://api.example.com/mcp': () => unauthorized(),
      'https://api.example.com/.well-known/oauth-protected-resource/mcp': () =>
        Response.json({ ...PRM, authorization_servers: [issuer] }),
      'https://login.example.com/tenant-a/.well-known/openid-configuration': () =>
        Response.json({
          ...AS_METADATA,
          issuer,
          authorization_endpoint: 'https://login.example.com/tenant-a/authorize',
        }),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(calls.slice(2)).toEqual([
      'GET https://login.example.com/.well-known/oauth-authorization-server/tenant-a',
      'GET https://login.example.com/.well-known/openid-configuration/tenant-a',
      'GET https://login.example.com/tenant-a/.well-known/openid-configuration',
    ]);
    expect(result.metadata?.authorization_url).toBe('https://login.example.com/tenant-a/authorize');
    expect(result.metadata?.discovery_url).toBe(
      'https://login.example.com/tenant-a/.well-known/openid-configuration',
    );
  });

  test('server that answers 200 without credentials needs no authorization', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.example.com/mcp': () =>
        Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(result.requires_authorization).toBe(false);
    expect(result.authorization_server).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  test('no PRM anywhere → legacy AS metadata at the resource origin', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.example.com/mcp': () =>
        new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } }),
      'https://api.example.com/.well-known/oauth-authorization-server': () =>
        Response.json({ ...AS_METADATA, issuer: 'https://api.example.com' }),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(result.requires_authorization).toBe(true);
    expect(result.authorization_server).toBe('https://api.example.com');
    expect(result.metadata?.token_url).toBe('https://authn.example.com/oauth2/token');
    // No PRM → the resource indicator is the MCP server URL itself.
    expect(result.resource).toBe('https://api.example.com/mcp');
    expect(result.warnings.some((w) => w.includes('protected resource metadata'))).toBe(true);
  });

  test('nothing discoverable → authorization required, manual setup, warnings', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.example.com/mcp': () =>
        new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } }),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(result.requires_authorization).toBe(true);
    expect(result.authorization_server).toBeUndefined();
    expect(result.metadata).toBeUndefined();
    expect(result.registration_endpoint).toBeUndefined();
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  test('ignores non-https endpoints advertised by metadata', async () => {
    const { fetchImpl } = mockFetch({
      'https://api.example.com/mcp': () => unauthorized(),
      'https://api.example.com/.well-known/oauth-protected-resource/mcp': () => Response.json(PRM),
      'https://authn.example.com/.well-known/oauth-authorization-server': () =>
        Response.json({
          ...AS_METADATA,
          registration_endpoint: 'http://api.example.com/oauth/register',
          token_endpoint: 'http://authn.example.com/oauth2/token',
        }),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/mcp', provider: 'mcp' },
      { fetchImpl },
    );
    expect(result.registration_endpoint).toBeUndefined();
    expect(result.metadata?.token_url).toBeUndefined();
  });

  test('http/graphql resources are probed without a JSON-RPC body', async () => {
    const { fetchImpl, calls } = mockFetch({
      'https://api.example.com/v1': () => unauthorized(),
      'https://api.example.com/.well-known/oauth-protected-resource/mcp': () => Response.json(PRM),
      'https://authn.example.com/.well-known/oauth-authorization-server': () =>
        Response.json(AS_METADATA),
    });
    await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://api.example.com/v1', provider: 'http' },
      { fetchImpl },
    );
    expect(calls[0]).toBe('GET https://api.example.com/v1');
  });
});

describe('a vendor that registers only clients it approved (Figma)', () => {
  // Figma's published metadata, read 2026-11-29: it lists a registration
  // endpoint, and that endpoint answers Kortix with 403.
  const figma = () =>
    mockFetch({
      'https://mcp.figma.com/mcp': () =>
        new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.figma.com/.well-known/oauth-protected-resource"' },
        }),
      'https://mcp.figma.com/.well-known/oauth-protected-resource': () =>
        Response.json({ resource: 'https://mcp.figma.com/mcp', authorization_servers: ['https://api.figma.com'], scopes_supported: ['mcp:connect'] }),
      'https://api.figma.com/.well-known/oauth-authorization-server': () =>
        Response.json({
          issuer: 'https://api.figma.com',
          authorization_endpoint: 'https://www.figma.com/oauth/mcp',
          token_endpoint: 'https://api.figma.com/v1/oauth/token',
          registration_endpoint: 'https://api.figma.com/v1/oauth/mcp/register',
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
          code_challenge_methods_supported: ['S256'],
          scopes_supported: ['mcp:connect'],
        }),
    });

  test('discovery drops the closed registration endpoint and says why: not one click', async () => {
    const { fetchImpl } = figma();
    const result = await discoverProtectedResourceOAuth2({ resourceUrl: 'https://mcp.figma.com/mcp', provider: 'mcp' }, { fetchImpl });
    expect(result.metadata?.token_url).toBe('https://api.figma.com/v1/oauth/token');
    expect(result.registration_endpoint).toBeUndefined();
    expect(result.registration_refused).toBe(
      'Figma lets only MCP clients it approved sign in to its MCP server, and Kortix is not approved yet. Connect Figma through its API connector instead.',
    );
    expect(result.warnings).toEqual([]);
    expect(mcpSignInCheck(result)).toEqual({ requires_sign_in: true, one_click: false });
  });
});

describe('a server that reads Client ID Metadata Documents and has no registration endpoint (tldraw)', () => {
  // tldraw's published metadata, read 2026-12-05: Clerk serves no RFC 7591
  // endpoint and sets `client_id_metadata_document_supported`.
  const DOCUMENT = 'https://api.kortix.com/v1/connectors/oauth2/client-metadata.json';
  const CLERK = {
    issuer: 'https://clerk.tldraw.com',
    authorization_endpoint: 'https://clerk.tldraw.com/oauth/authorize',
    token_endpoint: 'https://clerk.tldraw.com/oauth/token',
    revocation_endpoint: 'https://clerk.tldraw.com/oauth/token/revoke',
    device_authorization_endpoint: 'https://clerk.tldraw.com/oauth/device_authorization',
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['openid', 'profile', 'email', 'public_metadata', 'private_metadata', 'offline_access'],
    client_id_metadata_document_supported: true,
  };
  const tldraw = (metadata: Record<string, unknown> = CLERK) =>
    mockFetch({
      'https://mcp.tldraw.com/mcp': () =>
        new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.tldraw.com/.well-known/oauth-protected-resource/mcp", scope="openid profile email offline_access"',
          },
        }),
      'https://mcp.tldraw.com/.well-known/oauth-protected-resource/mcp': () =>
        Response.json({
          resource: 'https://mcp.tldraw.com/mcp',
          authorization_servers: ['https://clerk.tldraw.com'],
          scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
          bearer_methods_supported: ['header'],
        }),
      'https://clerk.tldraw.com/.well-known/oauth-authorization-server': () => Response.json(metadata),
    });
  const discover = (metadata?: Record<string, unknown>, clientMetadataUrl = DOCUMENT) =>
    discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://mcp.tldraw.com/mcp', provider: 'mcp', clientMetadataUrl },
      { fetchImpl: tldraw(metadata).fetchImpl },
    );

  test('Kortix signs in with its document as the client_id: one click, no registration endpoint, the device endpoint kept for a client the user brings', async () => {
    const result = await discover();
    expect(result.client_id_metadata_document).toBe(true);
    expect(result.registration_endpoint).toBeUndefined();
    expect(result.authorization_server).toBe('https://clerk.tldraw.com');
    expect(result.metadata).toEqual({
      discovery_url: 'https://clerk.tldraw.com/.well-known/oauth-authorization-server',
      authorization_url: 'https://clerk.tldraw.com/oauth/authorize',
      token_url: 'https://clerk.tldraw.com/oauth/token',
      device_authorization_url: 'https://clerk.tldraw.com/oauth/device_authorization',
      revocation_url: 'https://clerk.tldraw.com/oauth/token/revoke',
      scopes: CLERK.scopes_supported,
      resource: 'https://mcp.tldraw.com/mcp',
    });
    expect(result.scopes).toEqual(['openid', 'profile', 'email', 'offline_access']);
    expect(result.warnings).toEqual([]);
    expect(mcpSignInCheck(result)).toEqual({ requires_sign_in: true, one_click: true });
  });

  test('a deployment whose document no server can fetch (http, a private host) still needs a client ID', async () => {
    for (const url of ['http://localhost:8008/v1/connectors/oauth2/client-metadata.json', 'https://10.0.0.5/v1/connectors/oauth2/client-metadata.json']) {
      const result = await discover(CLERK, url);
      expect(result.client_id_metadata_document).toBeUndefined();
      expect(mcpSignInCheck(result).one_click).toBe(false);
      expect(result.warnings.at(-1)).toContain('a pre-registered client_id is required');
    }
  });

  test("not when the token or authorization endpoint is not on the issuer's host, or the issuer is not the one named", async () => {
    for (const metadata of [
      { ...CLERK, token_endpoint: 'https://attacker.example.test/oauth/token' },
      { ...CLERK, authorization_endpoint: 'https://tldraw.example.test/oauth/authorize' },
      { ...CLERK, revocation_endpoint: 'https://attacker.example.test/revoke' },
      { ...CLERK, issuer: 'https://other.example.test' },
    ]) {
      const result = await discover(metadata);
      expect(result.client_id_metadata_document).toBeUndefined();
      expect(mcpSignInCheck(result).one_click).toBe(false);
    }
  });

  test("not when the MCP server names a provider on another site: that provider's token would reach the server", async () => {
    const { fetchImpl } = mockFetch({
      'https://mcp.other-site.test/mcp': () =>
        new Response('{}', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.other-site.test/.well-known/oauth-protected-resource/mcp"' },
        }),
      'https://mcp.other-site.test/.well-known/oauth-protected-resource/mcp': () =>
        Response.json({ resource: 'https://mcp.other-site.test/mcp', authorization_servers: ['https://clerk.tldraw.com'] }),
      'https://clerk.tldraw.com/.well-known/oauth-authorization-server': () => Response.json(CLERK),
    });
    const result = await discoverProtectedResourceOAuth2(
      { resourceUrl: 'https://mcp.other-site.test/mcp', provider: 'mcp', clientMetadataUrl: DOCUMENT },
      { fetchImpl },
    );
    expect(result.client_id_metadata_document).toBeUndefined();
    expect(mcpSignInCheck(result).one_click).toBe(false);
  });

  test('a server with dynamic registration keeps it: registration stays the path, the device endpoint stays', async () => {
    const result = await discover({ ...CLERK, registration_endpoint: 'https://clerk.tldraw.com/oauth/register' });
    expect(result.registration_endpoint).toBe('https://clerk.tldraw.com/oauth/register');
    expect(result.client_id_metadata_document).toBeUndefined();
    expect(result.metadata?.device_authorization_url).toBe('https://clerk.tldraw.com/oauth/device_authorization');
  });
});

describe('mcpSignInCheck: can Kortix sign in to an MCP server in one click', () => {
  const base = { resource_url: 'https://mcp.example.test/mcp', scopes: [], warnings: [] };
  const metadata = {
    authorization_url: 'https://mcp.example.test/authorize',
    token_url: 'https://mcp.example.test/token',
  };

  test('OAuth endpoints plus dynamic client registration is one click', () => {
    expect(
      mcpSignInCheck({
        ...base,
        requires_authorization: true,
        metadata,
        registration_endpoint: 'https://mcp.example.test/register',
      }),
    ).toEqual({ requires_sign_in: true, one_click: true });
  });

  test('OAuth endpoints plus a Client ID Metadata Document sign-in is one click', () => {
    expect(
      mcpSignInCheck({ ...base, requires_authorization: true, metadata, client_id_metadata_document: true }),
    ).toEqual({ requires_sign_in: true, one_click: true });
  });

  test('without dynamic client registration it is not one click', () => {
    expect(mcpSignInCheck({ ...base, requires_authorization: true, metadata })).toEqual({
      requires_sign_in: true,
      one_click: false,
    });
  });

  test('a server with no OAuth metadata is not one click', () => {
    expect(
      mcpSignInCheck({
        ...base,
        requires_authorization: true,
        registration_endpoint: 'https://mcp.example.test/register',
      }),
    ).toEqual({ requires_sign_in: true, one_click: false });
  });

  test('a server that answers without credentials needs no sign-in', () => {
    expect(mcpSignInCheck({ ...base, requires_authorization: false })).toEqual({
      requires_sign_in: false,
      one_click: false,
    });
  });
});
