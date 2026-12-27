import { expect, test } from 'bun:test';

import { allowsFraming, probeExternalSite } from './external';

const web = 'https://www.kortix.com';
const framed = (headers: Record<string, string>) => allowsFraming(new Headers(headers), web);

test('no framing headers: frameable', () => {
  expect(framed({})).toBe(true);
});

test('X-Frame-Options DENY and SAMEORIGIN refuse framing', () => {
  expect(framed({ 'x-frame-options': 'DENY' })).toBe(false);
  expect(framed({ 'x-frame-options': 'sameorigin' })).toBe(false);
});

test('CSP frame-ancestors decides and overrides X-Frame-Options', () => {
  expect(framed({ 'content-security-policy': "frame-ancestors 'none'" })).toBe(false);
  expect(framed({ 'content-security-policy': "default-src 'self'; frame-ancestors 'self'" })).toBe(false);
  expect(framed({ 'content-security-policy': 'frame-ancestors *', 'x-frame-options': 'DENY' })).toBe(true);
  expect(framed({ 'content-security-policy': 'frame-ancestors https:' })).toBe(true);
  expect(framed({ 'content-security-policy': "frame-ancestors 'self' https://*.kortix.com" })).toBe(true);
  expect(framed({ 'content-security-policy': 'frame-ancestors https://www.kortix.com' })).toBe(true);
  expect(framed({ 'content-security-policy': 'frame-ancestors https://example.com' })).toBe(false);
  expect(framed({ 'content-security-policy': 'frame-ancestors http://www.kortix.com' })).toBe(false);
});

test('every CSP policy must allow it', () => {
  expect(framed({ 'content-security-policy': "frame-ancestors *, frame-ancestors 'none'" })).toBe(false);
});

test('a CSP without frame-ancestors falls back to X-Frame-Options', () => {
  expect(framed({ 'content-security-policy': "default-src 'self'", 'x-frame-options': 'DENY' })).toBe(false);
  expect(framed({ 'content-security-policy': "default-src 'self'" })).toBe(true);
});

/** A guarded fetch as the SSRF guard behaves: it checks each URL, and its response names the pinned IP. */
const pinned = (html: string, checked: string[]) =>
  (async (_url: string, init: { checkUrl?: (url: URL, from: URL | null) => void }) => {
    checked.forEach((href, index) => init.checkUrl?.(new URL(href), index ? new URL(checked[index - 1]!) : null));
    const response = new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    Object.defineProperty(response, 'url', { value: 'https://203.0.113.7/app/' });
    return response;
  }) as unknown as Parameters<typeof probeExternalSite>[2];

test('the icon resolves against the page the guard reached, never the pinned IP', async () => {
  const page = '<html><head><link rel="icon" href="/static/icon.svg"></head></html>';
  const redirected = await probeExternalSite('https://tool.example.com/', web,
    pinned(page, ['https://tool.example.com/', 'https://www.tool.example.com/app/']));
  expect(redirected).toEqual({ frameable: true, iconUrl: 'https://www.tool.example.com/static/icon.svg' });
  const none = await probeExternalSite('https://tool.example.com/app/', web, pinned('<html></html>', ['https://tool.example.com/app/']));
  expect(none.iconUrl).toBe('https://tool.example.com/favicon.ico');
});

test('a page that links an icon on another host gets the favicon.ico of the origin the guard reached', async () => {
  const page = '<html><head><link rel="icon" href="https://internal.example.net/x.png"></head></html>';
  const probed = await probeExternalSite('https://tool.example.com/', web, pinned(page, ['https://tool.example.com/']));
  expect(probed.iconUrl).toBe('https://tool.example.com/favicon.ico');
});

test('a site the API cannot reach is frameable, with no icon', async () => {
  const refused = (async () => { throw new Error('private address'); }) as unknown as Parameters<typeof probeExternalSite>[2];
  expect(await probeExternalSite('https://10.0.0.5/x', web, refused)).toEqual({ frameable: true, iconUrl: null });
});
