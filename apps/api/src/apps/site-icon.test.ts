import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { appIconClaim, appIconUrl, externalIconUrl, MAX_ICON_BYTES, siteIconPath } from './site-icon';
import type { SiteFile } from './static-site';

const file = (path: string, contentType: string, sizeBytes = 512): SiteFile => ({ path, sha256: `sha-${path}`, sizeBytes, contentType });
const site = (...files: SiteFile[]) => new Map(files.map((entry) => [entry.path, entry]));
const page = (head: string) => `<!doctype html><html><head><title>CRM</title>${head}</head><body><div id="root"></div></body></html>`;

const svg = file('favicon.svg', 'image/svg+xml');
const ico = file('favicon.ico', 'image/x-icon');

describe('siteIconPath: the icon a browser shows for a static site', () => {
  test('the file index.html links as rel="icon", root-relative or page-relative, query and hash dropped', () => {
    expect(siteIconPath(page('<link rel="icon" type="image/svg+xml" href="/favicon.svg">'), site(svg, ico))).toBe('favicon.svg');
    const png = file('img/logo.png', 'image/png');
    expect(siteIconPath(page("<link rel='shortcut icon' href='img/logo.png?v=3#x'>"), site(png))).toBe('img/logo.png');
    expect(siteIconPath(page('<LINK REL="Icon" HREF="./img/logo.png">'), site(png))).toBe('img/logo.png');
  });

  test('a percent-encoded name names the stored file', () => {
    const spaced = file('my icon.svg', 'image/svg+xml');
    expect(siteIconPath(page('<link rel="icon" href="/my%20icon.svg">'), site(spaced))).toBe('my icon.svg');
    expect(siteIconPath(page('<link rel="icon" href="/%E0%A4%A.svg">'), site(spaced))).toBeNull();
  });

  test('apple-touch-icon counts when no rel="icon" link is there', () => {
    const touch = file('apple-touch-icon.png', 'image/png');
    expect(siteIconPath(page('<link rel="apple-touch-icon" href="/apple-touch-icon.png">'), site(touch))).toBe('apple-touch-icon.png');
  });

  test('a link the site cannot serve as an image falls back to favicon.ico, else no icon', () => {
    const missing = page('<link rel="icon" href="/vite.svg">');
    expect(siteIconPath(missing, site(ico))).toBe('favicon.ico');
    expect(siteIconPath(missing, site(svg))).toBeNull();
    // Another origin, a data: URL and a non-image file are not the site's icon file.
    expect(siteIconPath(page('<link rel="icon" href="https://cdn.example.com/icon.svg">'), site(ico))).toBe('favicon.ico');
    expect(siteIconPath(page('<link rel="icon" href="data:image/svg+xml,%3Csvg%3E%3C/svg%3E">'), site())).toBeNull();
    expect(siteIconPath(page('<link rel="icon" href="/notes.txt">'), site(file('notes.txt', 'text/plain')))).toBeNull();
  });

  test('a site with no index.html shows its favicon.ico', () => {
    expect(siteIconPath(null, site(ico))).toBe('favicon.ico');
    expect(siteIconPath(null, site(svg))).toBeNull();
  });

  test('a file over 1 MiB or an empty file is no icon', () => {
    expect(siteIconPath(page('<link rel="icon" href="/big.png">'), site(file('big.png', 'image/png', MAX_ICON_BYTES + 1)))).toBeNull();
    expect(siteIconPath(page('<link rel="icon" href="/empty.png">'), site(file('empty.png', 'image/png', 0)))).toBeNull();
    expect(siteIconPath(page('<link rel="icon" href="/max.png">'), site(file('max.png', 'image/png', MAX_ICON_BYTES)))).toBe('max.png');
  });

  test('a link in the body is not the page icon', () => {
    expect(siteIconPath('<html><head></head><body><link rel="icon" href="/favicon.svg"></body></html>', site(svg))).toBeNull();
  });
});

describe('externalIconUrl: the icon of an external App page', () => {
  test('its rel="icon" link, absolute against the page', () => {
    expect(externalIconUrl(page('<link rel="icon" href="/static/icon.svg">'), 'https://tool.example.com/app/'))
      .toBe('https://tool.example.com/static/icon.svg');
  });

  test('no link, or no page read: favicon.ico on the page origin', () => {
    expect(externalIconUrl(page(''), 'https://tool.example.com/app/')).toBe('https://tool.example.com/favicon.ico');
    expect(externalIconUrl(null, 'https://tool.example.com/app/')).toBe('https://tool.example.com/favicon.ico');
  });

  test('an icon on another origin is not used: the origin the API fetched is the only one viewers load from', () => {
    expect(externalIconUrl(page('<link rel="icon" href="https://cdn.example.com/icon.png">'), 'https://tool.example.com/'))
      .toBe('https://tool.example.com/favicon.ico');
    expect(externalIconUrl(page('<link rel="icon" href="http://tool.example.com/icon.png">'), 'https://tool.example.com/'))
      .toBe('https://tool.example.com/favicon.ico');
    expect(externalIconUrl(page('<link rel="icon" href="https://tool.example.com:8443/icon.png">'), 'https://tool.example.com/'))
      .toBe('https://tool.example.com/favicon.ico');
  });

  test('an http page has no icon', () => {
    expect(externalIconUrl(null, 'http://tool.example.com/')).toBeNull();
  });
});

describe('appIconUrl: the signed icon URL', () => {
  const deploymentId = '0b6c1f8e-2f4d-4c55-9a3e-6f1d2b7c8a90';

  afterEach(() => setSystemTime());

  test('names the release, verifies, and stays the same within its 12 h window', () => {
    const at = Date.UTC(2026, 11, 5, 13, 0, 0);
    // The verify reads the clock: pin it to the mint time, so the token is not
    // judged against the real date (it expired on 2026-12-07 00:00 UTC).
    setSystemTime(new Date(at));
    const url = appIconUrl(deploymentId, at);
    expect(url).toMatch(/\/v1\/apps\/icons\/[^/]+$/);
    expect(appIconUrl(deploymentId, at + 60_000)).toBe(url);
    const claim = appIconClaim(url.split('/').pop()!);
    expect(claim?.deploymentId).toBe(deploymentId);
    // Valid for at least 24 h after it was minted.
    expect(claim!.exp - at).toBeGreaterThanOrEqual(24 * 60 * 60_000);
  });

  test('a forged, expired or foreign token names nothing', () => {
    const token = appIconUrl(deploymentId).split('/').pop()!;
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ d: 'another-release', exp: Date.now() + 60_000, nonce: '' })).toString('base64url');
    expect(appIconClaim(`${forged}.${mac}`)).toBeNull();
    // Change the first MAC character to one it is not: a fixed 'x' left the MAC
    // unchanged in a window whose real MAC starts with 'x' (1 window in 64).
    const tampered = `${mac![0] === 'x' ? 'y' : 'x'}${mac!.slice(1)}`;
    expect(appIconClaim(`${body}.${tampered}`)).toBeNull();
    expect(appIconClaim(appIconUrl(deploymentId, Date.now() - 3 * 24 * 60 * 60_000).split('/').pop()!)).toBeNull();
    expect(appIconClaim('not-a-token')).toBeNull();
  });
});
