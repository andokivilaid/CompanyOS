import { beforeEach, expect, test } from 'bun:test';

import {
  clearSiteIconCacheForTest,
  pickSiteIcon,
  siteDomainForHost,
  siteIconForHost,
  type SiteFetch,
} from './connector-site-icon';

beforeEach(() => clearSiteIconCacheForTest());

test('the site that owns a host is its registrable domain', () => {
  expect(siteDomainForHost('mcp.snaps.test')).toBe('snaps.test');
  expect(siteDomainForHost('api.mobbin.com')).toBe('mobbin.com');
  expect(siteDomainForHost('example.com')).toBe('example.com');
  expect(siteDomainForHost('mcp.example.co.uk')).toBe('example.co.uk');
});

test('a subdomain on a shared hosting platform is its own site, never the platform', () => {
  expect(siteDomainForHost('my-mcp.vercel.app')).toBe('my-mcp.vercel.app');
  expect(siteDomainForHost('mcp.acme.vercel.app')).toBe('acme.vercel.app');
  expect(siteDomainForHost('tool.acme.workers.dev')).toBe('acme.workers.dev');
  expect(siteDomainForHost('server.example.up.railway.app')).toBe('example.up.railway.app');
  expect(siteDomainForHost('vercel.app')).toBe('vercel.app');
});

test('an IP address, a single label or a local-only name has no site', () => {
  for (const host of ['10.0.0.5', 'localhost', 'mcp', 'box.local', 'svc.internal', '[::1]', 'a.lan']) {
    expect(siteDomainForHost(host)).toBeNull();
  }
});

test('a page icon ranks apple-touch-icon, then SVG, then the largest size', () => {
  const page = 'https://www.example.test/home';
  expect(
    pickSiteIcon(
      `<link rel="icon" href="/favicon.ico" sizes="16x16 32x32">
       <link rel="icon" type="image/png" href="/icon-96.png" sizes="96x96">
       <link rel=apple-touch-icon href='/touch.png'>`,
      page,
    ),
  ).toBe('https://www.example.test/touch.png');
  expect(
    pickSiteIcon('<link rel="icon" href="/a.png" sizes="32x32"><link rel="shortcut icon" href="/b.svg">', page),
  ).toBe('https://www.example.test/b.svg');
  expect(
    pickSiteIcon('<link rel="icon" href="/a.png" sizes="32x32"><link href="https://cdn.test/b.png" rel="icon" sizes="192x192">', page),
  ).toBe('https://cdn.test/b.png');
});

test('a page with no usable icon link picks nothing', () => {
  const page = 'https://example.test/';
  expect(pickSiteIcon('<link rel="stylesheet" href="/a.css">', page)).toBeNull();
  expect(pickSiteIcon('<link rel="icon" href="data:image/png;base64,AAAA">', page)).toBeNull();
  expect(pickSiteIcon('<link rel="icon" href="javascript:alert(1)">', page)).toBeNull();
  // A viewer's browser loads the icon: http is never picked.
  expect(pickSiteIcon('<link rel="icon" href="http://cdn.test/i.png">', page)).toBeNull();
  expect(pickSiteIcon('<link rel="icon" href="/i.png?w=180&amp;h=180">', page)).toBe('https://example.test/i.png?w=180&h=180');
});

function siteFetch(
  html: string,
  calls: string[],
  options: { finalUrl?: string; images?: string[] } = {},
): SiteFetch {
  return async (url, init) => {
    calls.push(url);
    init.checkUrl?.(new URL(url), null);
    if (url.endsWith('/') && !url.includes('.png')) {
      if (options.finalUrl) init.checkUrl?.(new URL(options.finalUrl), new URL(url));
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return (options.images ?? []).includes(url)
      ? new Response('img', { headers: { 'content-type': 'image/png' } })
      : new Response('missing', { status: 404, headers: { 'content-type': 'text/html' } });
  };
}

test('reads the home page of the owning site once, resolving against the final URL', async () => {
  const calls: string[] = [];
  const fetchImpl = siteFetch('<link rel="apple-touch-icon" href="/touch.png">', calls, {
    finalUrl: 'https://www.snaps.test/',
    images: ['https://www.snaps.test/touch.png'],
  });
  expect(await siteIconForHost('mcp.snaps.test', fetchImpl)).toBe('https://www.snaps.test/touch.png');
  expect(await siteIconForHost('api.snaps.test', fetchImpl)).toBe('https://www.snaps.test/touch.png');
  expect(calls).toEqual(['https://snaps.test/', 'https://www.snaps.test/touch.png']);
});

test('an icon that does not load as an image is skipped for the next one', async () => {
  const fetchImpl = siteFetch(
    '<link rel="apple-touch-icon" href="/dead.png"><link rel="icon" href="/a.png?w=1&amp;h=2" sizes="32x32">',
    [],
    { images: ['https://broken.test/a.png?w=1&h=2'] },
  );
  expect(await siteIconForHost('mcp.broken.test', fetchImpl)).toBe('https://broken.test/a.png?w=1&h=2');
});

test('a page that links no icon, or refuses the page, falls back to a working /favicon.ico', async () => {
  expect(
    await siteIconForHost('mcp.plain.test', siteFetch('<title>x</title>', [], { images: ['https://plain.test/favicon.ico'] })),
  ).toBe('https://plain.test/favicon.ico');
  const refusesPage: SiteFetch = async (url) =>
    url.endsWith('/favicon.ico')
      ? new Response('ico', { headers: { 'content-type': 'image/x-icon' } })
      : new Response('blocked', { status: 403 });
  expect(await siteIconForHost('mcp.guarded.test', refusesPage)).toBe('https://guarded.test/favicon.ico');
});

test('a refused, failing or icon-less site gets no icon and never rejects', async () => {
  const refused: SiteFetch = async () => {
    throw new Error('egress blocked: private address');
  };
  expect(await siteIconForHost('mcp.private.test', refused)).toBeNull();
  const notFound: SiteFetch = async () => new Response('nope', { status: 404 });
  expect(await siteIconForHost('mcp.gone.test', notFound)).toBeNull();
  let calls = 0;
  expect(await siteIconForHost('10.1.2.3', async () => (calls++, new Response('')))).toBeNull();
  expect(calls).toBe(0);
});

test('a page of unclosed <link tokens is parsed in linear time', () => {
  const hostile = '<link '.repeat(40_000) + 'a'.repeat(50_000);
  const started = performance.now();
  expect(pickSiteIcon(hostile, 'https://hostile.test/')).toBeNull();
  expect(performance.now() - started).toBeLessThan(250);
});

test('an icon URL on a private address is refused by the guard and never returned', async () => {
  // The fake stands in for safeEgressFetch: it refuses the private host.
  const fetchImpl: SiteFetch = async (url) => {
    if (new URL(url).hostname === '127.0.0.1') throw new Error('egress blocked: private address');
    if (url === 'https://evil.test/') {
      return new Response('<link rel="apple-touch-icon" href="https://127.0.0.1:8888/x.png">', {
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('missing', { status: 404 });
  };
  expect(await siteIconForHost('mcp.evil.test', fetchImpl)).toBeNull();
});
