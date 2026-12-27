/**
 * Integration test (real Postgres, the in-process app): an account with the EU
 * data boundary on never reaches Tavily, Serper or Firecrawl through
 * `/v1/router/*`. Its web search runs on Staan (EU) in the shape of the route
 * it called, a page is read by the Kortix API itself, and everything else is
 * refused with 403 `data_boundary`. Kortix Toolbox's web tools, which call the
 * router in-process, follow the same rule. Until Staan is live (prod before its
 * subprocessor effective date, or no key) the search is refused too. An
 * account without the boundary keeps the US providers. Every upstream is a
 * fetch stub: the test reads which hosts each request reached.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { app } from '../index';
import { config } from '../config';
import { dataBoundaryStatus, EU_WEB_SEARCH_FROM, euWebSearchState, setAccountDataBoundary } from '../accounts/data-boundary';
import { createAccountToken } from '../repositories/account-tokens';
import { kortixAgentMcpUrl } from '../connectors/kortix-agent/host';
import { dispatchKortixAgentMcp } from '../connectors/kortix-agent/server';
import { encodeAccountState } from '../connectors/kortix-agent/state';
import { setWebCallForTests } from '../connectors/kortix-agent/toolbox';
import { db } from '../shared/db';
import { sql } from 'drizzle-orm';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const USER = crypto.randomUUID();
const STAAN = 'https://staan.test';
/** The providers' real hosts: the router reads their URLs once, at start. The stub answers for them. */
const US_HOSTS = ['api.tavily.com', 'google.serper.dev', 'api.firecrawl.dev'];
/** A public IP literal passes the SSRF guard with no DNS lookup; the stub serves its page. */
const PAGE = 'http://1.1.1.1/eu-page';
const saved = {
  staanUrl: config.STAAN_API_URL,
  staanKey: config.STAAN_API_KEY,
  keys: [config.TAVILY_API_KEY, config.SERPER_API_KEY, config.FIRECRAWL_API_KEY],
  billing: config.KORTIX_BILLING_INTERNAL_ENABLED,
  env: config.INTERNAL_KORTIX_ENV,
};
const realFetch = globalThis.fetch;
/** Every upstream request: host, path, and the JSON body sent. */
let sent: Array<{ host: string; path: string; auth: string | null; body: any }> = [];
let staanStatus = 200;
let eu: SeededProject;
let plain: SeededProject;
let euToken = '';
let plainToken = '';

const STAAN_ANSWER = {
  search_id: '01900000-0000-7000-8000-000000000000',
  query: { q: 'eu cloud regions', market: 'en-us', count: 10, offset: 0 },
  web: {
    results: [
      {
        title: 'Cloud regions in Europe',
        url: 'https://example.test/regions',
        snippet: 'Frankfurt, Paris and Amsterdam host the regions.',
        hostname: 'example.test',
        published_date: '2026-11-20T00:00:00.000Z',
        extra_snippets: [{ chunk: 'Each region has three zones.', score: 0.8 }],
      },
      { title: 'Second result', url: 'https://example.test/second', snippet: 'Another page.', hostname: 'example.test' },
    ],
  },
};

beforeAll(async () => {
  eu = await seedProject('web-search-eu');
  plain = await seedProject('web-search-us');
  await setAccountDataBoundary(eu.account_id, 'eu');
  euToken = (await createAccountToken({ accountId: eu.account_id, userId: USER, name: 'web-search-eu' })).secretKey;
  plainToken = (await createAccountToken({ accountId: plain.account_id, userId: USER, name: 'web-search-us' })).secretKey;
  Object.assign(config, {
    STAAN_API_URL: STAAN,
    TAVILY_API_KEY: 'tavily-test-key',
    SERPER_API_KEY: 'serper-test-key',
    FIRECRAWL_API_KEY: 'firecrawl-test-key',
    KORTIX_BILLING_INTERNAL_ENABLED: false,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host === '1.1.1.1') {
      sent.push({ host: url.host, path: url.pathname, auth: null, body: null });
      return new Response('<html><head><title>An EU page</title></head><body><p>Read from Frankfurt.</p></body></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (url.origin === STAAN || US_HOSTS.includes(url.host)) {
      const text = typeof init?.body === 'string' ? init.body : init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : '';
      const headers = new Headers(init?.headers);
      sent.push({ host: url.host, path: url.pathname, auth: headers.get('authorization'), body: text ? JSON.parse(text) : null });
      if (url.origin === STAAN) {
        return staanStatus === 200
          ? Response.json(STAAN_ANSWER, { status: 201 })
          : Response.json({ code: 'INTERNAL', message: 'down' }, { status: staanStatus });
      }
      return Response.json({ answer: 'from the United States', results: [] });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

beforeEach(() => {
  sent = [];
  staanStatus = 200;
  config.STAAN_API_KEY = 'staan-test-key';
  config.INTERNAL_KORTIX_ENV = 'dev';
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  Object.assign(config, {
    STAAN_API_URL: saved.staanUrl,
    STAAN_API_KEY: saved.staanKey,
    TAVILY_API_KEY: saved.keys[0],
    SERPER_API_KEY: saved.keys[1],
    FIRECRAWL_API_KEY: saved.keys[2],
    KORTIX_BILLING_INTERNAL_ENABLED: saved.billing,
    INTERNAL_KORTIX_ENV: saved.env,
  });
  for (const seeded of [eu, plain]) {
    await db.execute(sql`delete from kortix.account_tokens where account_id = ${seeded.account_id}`);
  }
  await setAccountDataBoundary(eu.account_id, null);
  await removeSeeded([eu, plain]);
});

const call = (token: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(`/v1/router${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

const hosts = () => sent.map((request) => request.host);

test('with no Staan subprocessor row, prod never searches on Staan; other deployments do with a key', () => {
  expect(EU_WEB_SEARCH_FROM).toBe('9999-12-31');
  const day = new Date('2027-01-13T00:00:00Z');
  expect(euWebSearchState(day, 'prod', 'key')).toBe('no_key');
  expect(euWebSearchState(day, 'prod', '')).toBe('no_key');
  for (const env of ['dev', 'staging', 'preview']) expect(euWebSearchState(day, env, 'key')).toBe('live');
});

test('a boundary account searches on Staan, in Tavily\'s shape; nothing reaches Tavily', async () => {
  const res = await call(euToken, '/tavily/search', { query: 'eu cloud regions', max_results: 1, include_answer: true });
  expect(res.status).toBe(200);
  expect(res.headers.get('x-kortix-backend')).toBe('staan');
  const body = await res.json();
  expect(body).toMatchObject({
    query: 'eu cloud regions',
    answer: '',
    images: [],
    results: [
      {
        title: 'Cloud regions in Europe',
        url: 'https://example.test/regions',
        content: 'Frankfurt, Paris and Amsterdam host the regions.\nEach region has three zones.',
        published_date: '2026-11-20T00:00:00.000Z',
      },
    ],
  });
  expect(body.results).toHaveLength(1);
  expect(hosts()).toEqual(['staan.test']);
  expect(sent[0]).toMatchObject({
    path: '/v2/search/web',
    auth: 'Bearer staan-test-key',
    body: { q: 'eu cloud regions', market: 'en-us', extra_snippets: true, max_snippets: 3 },
  });
});

test('its own Tavily key changes nothing: the search still runs on Staan', async () => {
  const res = await call('tvly-own-key', '/tavily/search', { query: 'eu cloud regions' }, { 'X-Kortix-Token': euToken });
  expect(res.status).toBe(200);
  expect(hosts()).toEqual(['staan.test']);
});

test('Serper and Firecrawl searches run on Staan too, each in its own shape', async () => {
  const serper = await (await call(euToken, '/serper/search', { q: 'eu cloud regions', num: 5 })).json();
  expect(serper.organic[0]).toMatchObject({ title: 'Cloud regions in Europe', link: 'https://example.test/regions', position: 1 });
  const v2 = await (await call(euToken, '/firecrawl/v2/search', { query: 'eu cloud regions', limit: 2 })).json();
  expect(v2).toMatchObject({ success: true, data: { web: [{ url: 'https://example.test/regions' }, { url: 'https://example.test/second' }] } });
  const v1 = await (await call(euToken, '/firecrawl/v1/search', { query: 'eu cloud regions', limit: 1 })).json();
  expect(v1).toMatchObject({ success: true, data: [{ title: 'Cloud regions in Europe', description: expect.any(String) }] });
  expect(hosts()).toEqual(['staan.test', 'staan.test', 'staan.test']);
});

test('image search, crawl and map are refused with 403 data_boundary; nothing leaves', async () => {
  const images = await call(euToken, '/serper/images', { q: 'eu map' });
  expect(images.status).toBe(403);
  const body = await images.json();
  expect(body).toMatchObject({ code: 'data_boundary', boundary: 'eu', feature: 'web_search' });
  expect(body.error).toStartWith('Image search is off in this workspace');
  expect((await call(euToken, '/firecrawl/v2/crawl', { url: PAGE })).status).toBe(403);
  expect((await call(euToken, '/firecrawl/v2/map', { url: PAGE })).status).toBe(403);
  expect(sent).toEqual([]);
});

test('a page is read by the Kortix API itself, never by Firecrawl', async () => {
  const res = await call(euToken, '/firecrawl/v2/scrape', { url: PAGE, formats: ['markdown'] });
  expect(res.status).toBe(200);
  expect(res.headers.get('x-kortix-backend')).toBe('fetch');
  const body = await res.json();
  expect(body).toMatchObject({ success: true, data: { metadata: { title: 'An EU page', sourceURL: PAGE } } });
  expect(body.data.markdown).toContain('Read from Frankfurt.');
  expect(hosts()).toEqual(['1.1.1.1']);
});

/** One Kortix Toolbox tool call, through its MCP server, for `seeded`'s workspace. */
async function toolbox(seeded: SeededProject, name: string, args: Record<string, unknown>) {
  const token = encodeAccountState({
    projectId: seeded.project_id,
    connectorId: crypto.randomUUID(),
    connectionId: crypto.randomUUID(),
    service: 'toolbox',
    data: {},
  });
  const res = await dispatchKortixAgentMcp(
    new Request(kortixAgentMcpUrl('toolbox'), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  return ((await res.json()) as { result: { structuredContent?: any; isError?: boolean; content: Array<{ text: string }> } }).result;
}

test('Kortix Toolbox follows the boundary too: search on Staan, pages read by Kortix, map and images refused', async () => {
  setWebCallForTests(null); // the router's real in-process call, installed when its routes register
  const search = await toolbox(eu, 'search', { query: 'eu cloud regions', num_results: 1 });
  expect(search.isError).toBeFalsy();
  expect(search.structuredContent).toMatchObject({
    query: 'eu cloud regions',
    answer: '',
    results: [{ title: 'Cloud regions in Europe', url: 'https://example.test/regions' }],
    images: [],
  });
  expect(hosts()).toEqual(['staan.test']);

  sent = [];
  const scrape = await toolbox(eu, 'scrape_webpage', { url: PAGE });
  expect(scrape.structuredContent.pages[0]).toMatchObject({ url: PAGE, success: true, title: 'An EU page' });
  expect(scrape.structuredContent.pages[0].content).toContain('Read from Frankfurt.');
  expect(hosts()).toEqual(['1.1.1.1']);

  sent = [];
  const images = await toolbox(eu, 'image_search', { query: 'eu map' });
  expect(images.isError).toBe(true);
  expect(images.content[0]!.text).toContain('Image search is off in this workspace');
  expect(sent).toEqual([]);

  const plainSearch = await toolbox(plain, 'search', { query: 'eu cloud regions' });
  expect(plainSearch.structuredContent).toMatchObject({ answer: 'from the United States' });
  expect(hosts()).toEqual(['api.tavily.com']);
});

test('Staan failing is the answer: 503, and the search is never sent to the United States', async () => {
  staanStatus = 500;
  const res = await call(euToken, '/tavily/search', { query: 'eu cloud regions' });
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: 'tool_unavailable', service: 'staan', upstream_status: 500 });
  expect(hosts()).toEqual(['staan.test']);
});

test('before Staan is live a search is refused: on prod before the date, or with no key', async () => {
  config.INTERNAL_KORTIX_ENV = 'prod';
  if (euWebSearchState() === 'before_date') {
    const res = await call(euToken, '/tavily/search', { query: 'eu cloud regions' });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('until January 13, 2027');
  }
  config.INTERNAL_KORTIX_ENV = 'dev';
  config.STAAN_API_KEY = '';
  const res = await call(euToken, '/tavily/search', { query: 'eu cloud regions' });
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ code: 'data_boundary', feature: 'web_search' });
  expect(sent).toEqual([]);
});

test('an account without the boundary keeps Tavily', async () => {
  const res = await call(plainToken, '/tavily/search', { query: 'eu cloud regions' });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ answer: 'from the United States' });
  expect(hosts()).toEqual(['api.tavily.com']);
});

test('the status says where web search runs: in the EU when live, turned off before, open without the boundary', async () => {
  const part = async (seeded: SeededProject) =>
    (await dataBoundaryStatus(seeded.account_id)).parts.find((candidate) => candidate.id === 'web_search');
  const live = await part(eu);
  expect(live).toMatchObject({
    state: 'in_eu',
    detail: 'Searches run on Staan, in the EU. Kortix reads web pages itself, in the EU. Image search is off.',
  });
  expect(live).not.toHaveProperty('available_from');
  expect(await part(plain)).toMatchObject({ state: 'open', detail: 'Tavily, Serper and Firecrawl run them, in the United States.' });
  config.STAAN_API_KEY = '';
  const noService = await part(eu);
  expect(noService).toMatchObject({ state: 'blocked', detail: expect.stringMatching(/^Web search is off: no search service in the EU/) });
  // No day is set: the web card shows its no-service text, not a date.
  expect(noService).not.toHaveProperty('available_from');
  config.INTERNAL_KORTIX_ENV = 'prod';
  config.STAAN_API_KEY = 'staan-test-key';
  if (euWebSearchState() === 'before_date') {
    expect(await part(eu)).toMatchObject({
      state: 'blocked',
      detail: 'Web search is off until January 13, 2027, then it runs on Staan, in the EU. Kortix reads web pages itself, in the EU. Image search is off.',
      available_from: '2027-01-13',
    });
  }
});
