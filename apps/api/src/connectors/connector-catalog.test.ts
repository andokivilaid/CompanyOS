import { describe, expect, test } from 'bun:test';

import { createConnectorCatalog } from './connector-catalog';

const item = (id: string, kind: string, name: string, domain: string, description = '') => ({
  id,
  kind,
  slug: id,
  name,
  domain,
  description,
  url: null,
  icon: `https://icons.example.test/${domain}.png`,
  categories: [],
  feeds: [],
  popularity: null,
});

const INDEX = [
  item('autumn-mcp', 'mcp', 'useautumn.com', 'useautumn.com', 'Billing on top of Stripe'),
  item('autumn-api', 'openapi', 'useautumn.com', 'useautumn.com', 'Billing on top of Stripe'),
  item('stripe-api', 'openapi', 'Stripe', 'stripe.com'),
  item('stripe-mcp', 'mcp', 'Stripe', 'stripe.com'),
  item('stripe-sync', 'mcp', 'Stripe Sync', 'stripesync.example', 'Mirror Stripe data'),
];

function catalog() {
  return createConnectorCatalog({
    fetch: (async () =>
      new Response(JSON.stringify({ data: INDEX }), {
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
  });
}

describe('connector catalogue exclusions', () => {
  const pipedream = item('discovered/pipedream-com-mcp', 'mcp', 'pipedream.com', 'pipedream.com');
  const mcpUrl = 'https://remote.mcp.pipedream.net/v3';
  const apiUrl = 'https://api.pipedream.com/v1/connect/{project_id}';
  const cat = () => createConnectorCatalog({
    fetch: async (url) => Response.json(String(url).endsWith('/api.json') ? {
      data: [
        ...INDEX,
        pipedream,
        { ...item('mirror-mcp', 'mcp', 'Mirror', 'mirror.example'), connectUrl: mcpUrl },
        { ...item('mirror-api', 'openapi', 'Mirror API', 'mirror.example'), url: apiUrl },
        item('unrelated', 'openapi', 'Unrelated', 'notpipedream.com'),
      ],
    } : {
      surfaces: [
        { type: 'mcp', slug: 'mirror-mcp', url: mcpUrl },
        { type: 'http', slug: 'mirror-api', url: apiUrl },
        { type: 'mcp', slug: 'stripe-mcp', url: 'https://mcp.stripe.com/' },
      ],
    }),
  });

  test('drops Pipedream from the upstream index before search and direct lookup', async () => {
    const catalogue = cat();
    expect((await catalogue.items()).map((entry) => entry.id)).toEqual([
      ...INDEX.map((entry) => entry.id), 'unrelated',
    ]);
    expect((await catalogue.list({ q: 'pipedream.com' })).items.map((entry) => entry.id)).toEqual(['unrelated']);
    await expect(catalogue.detail(pipedream.id)).rejects.toThrow('Connector not found');
  });

  test('drops Pipedream endpoints from another app’s connection ways', async () => {
    const catalogue = cat();
    expect((await catalogue.detail('stripe-mcp')).variants.map((variant) => variant.id)).toEqual(['stripe-mcp']);
    expect(await catalogue.surfaces('pipedream.com')).toEqual([]);
  });
});

describe('connector catalogue search', () => {
  test('returns one card per app, preferring its MCP surface', async () => {
    const page = await catalog().list({ q: 'stripe' });
    const domains = page.items.map((entry) => entry.domain);
    expect(new Set(domains).size).toBe(domains.length);
    expect(page.items.find((entry) => entry.domain === 'stripe.com')?.kind).toBe('mcp');
    expect(page.total).toBe(3);
  });

  test('ranks an exact name match first, then names that start with the query', async () => {
    const page = await catalog().list({ q: 'stripe' });
    expect(page.items.map((entry) => entry.name)).toEqual([
      'Stripe',
      'Stripe Sync',
      'useautumn.com',
    ]);
  });

  test('an exact category ranks with name prefixes, so a popular app in it comes before a niche app named after it', async () => {
    const index = [
      { ...item('gmail', 'mcp', 'Gmail', 'gmail.com', 'Read and send email in your inbox.'), categories: ['email'] },
      item('emailable', 'openapi', 'Emailable', 'emailable.com', 'Verify addresses'),
      item('sendgrid', 'openapi', 'SendGrid', 'sendgrid.com', 'Send transactional email'),
    ];
    const page = await createConnectorCatalog({
      fetch: (async () => new Response(JSON.stringify({ data: index }), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
    }).list({ q: 'email' });
    expect(page.items.map((entry) => entry.name)).toEqual(['Gmail', 'Emailable', 'SendGrid']);
  });

  test('browsing without a query also shows each app once, in index order', async () => {
    const page = await catalog().list({});
    expect(page.items.map((entry) => entry.domain)).toEqual([
      'useautumn.com',
      'stripe.com',
      'stripesync.example',
    ]);
  });
});

describe('connector catalogue sections', () => {
  test('a section heading counts apps, the same number its category filter returns', async () => {
    const cat = createConnectorCatalog({
      fetch: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { ...item('a-mcp', 'mcp', 'A', 'a.example'), categories: ['cloud'] },
              { ...item('a-api', 'openapi', 'A', 'a.example'), categories: ['cloud'] },
              { ...item('b-mcp', 'mcp', 'B', 'b.example'), categories: ['cloud'] },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    });
    const { sections, categories } = await cat.sections({});
    const cloud = sections.find((section) => section.key === 'cloud');
    if (!cloud) throw new Error('cloud section missing');
    const page = await cat.list({ category: 'cloud' });
    expect(cloud.total).toBe(2);
    expect(page.total).toBe(cloud.total);
    expect(categories.find((category) => category.key === 'cloud')?.count).toBe(2);
  });
});

describe('connector catalogue direct ids', () => {
  test('one id per app by join key, its MCP surface first', async () => {
    const ids = await catalog().directIds();
    expect(ids.get('stripe')).toBe('stripe-mcp');
    expect(ids.get('stripesync')).toBe('stripe-sync');
  });
});

describe('connector catalogue direct MCP URLs', () => {
  const mcp = (id: string, name: string, extra: Record<string, unknown>) => ({
    ...item(id, 'mcp', name, `${id}.example`),
    ...extra,
  });

  test('each app maps to its hosted MCP server URL, curated OAuth servers first', async () => {
    const index = [
      mcp('linear-discovered', 'Linear', { connectUrl: 'https://mirror.example/linear/mcp' }),
      mcp('linear-curated', 'Linear', {
        connectUrl: 'https://mcp.linear.app/mcp',
        feeds: ['curated'],
        auth: { kind: 'oauth' },
      }),
      mcp('no-url', 'Mural', {}),
      mcp('local', 'Local', { connectUrl: 'http://localhost:3000/mcp' }),
    ];
    const urls = await createConnectorCatalog({
      fetch: (async () =>
        new Response(JSON.stringify({ data: index }), {
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    }).directMcpUrls();
    expect(urls.get('linear')).toBe('https://mcp.linear.app/mcp');
    expect(urls.has('mural')).toBe(false);
    // Only https: Install never sends a user to a plain-http server.
    expect(urls.has('local')).toBe(false);
  });
});

describe('the catalogue is an index, never a list of what may be connected', () => {
  test('a registry MCP record without a URL gets the verified one: listed, one click, installable', async () => {
    const wispr = { ...item('discovered/wisprflow-ai-mcp', 'mcp', 'wisprflow.ai', 'wisprflow.ai'), feeds: ['discovered'] };
    const surface = {
      type: 'mcp',
      transports: ['streamable-http'],
      slug: 'wispr-flow-mcp-server',
      name: 'Wispr Flow MCP server',
      docs: 'https://docs.wisprflow.ai/articles/mcp',
      auth: { status: 'required', entries: [] },
    };
    const catalogue = createConnectorCatalog({
      fetch: (async (input: string | URL | Request) =>
        new Response(JSON.stringify(String(input).endsWith('/surface') ? { surfaces: [surface] } : { data: [wispr] }), {
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    const listed = (await catalogue.items()).find((entry) => entry.id === 'discovered/wisprflow-ai-mcp')!;
    expect({ url: listed.url, mcpUrl: listed.mcpUrl, oneClick: listed.oneClick }).toEqual({
      url: 'https://api.wisprflow.ai/connect/mcp',
      mcpUrl: 'https://api.wisprflow.ai/connect/mcp',
      oneClick: true,
    });
    const [way] = await catalogue.surfaces('wisprflow.ai');
    expect(way).toMatchObject({
      url: 'https://api.wisprflow.ai/connect/mcp',
      connector: { provider: 'mcp', url: 'https://api.wisprflow.ai/connect/mcp', transport: 'http' },
    });
  });
});

describe('an MCP server whose vendor refuses Kortix sign-in (Figma)', () => {
  test('its registry MCP record is not listed; the API record is', async () => {
    const page = await createConnectorCatalog({
      fetch: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { ...item('figma-mcp', 'mcp', 'Figma', 'figma.com'), connectUrl: 'https://mcp.figma.com/mcp' },
              item('figma-api', 'openapi', 'Figma', 'figma.com'),
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    }).list({ q: 'figma' });
    expect(page.items.map((entry) => entry.id)).toEqual(['figma-api']);
  });
});
