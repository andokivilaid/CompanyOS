import { expect, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { middleware } from './middleware';

const src = readFileSync(resolve(import.meta.dir, 'middleware.ts'), 'utf8');
const legalTermsRedirectSrc = readFileSync(
  resolve(import.meta.dir, 'lib/legal-terms-redirect.ts'),
  'utf8',
);
const publicRoutes = src.slice(
  src.indexOf('const PUBLIC_ROUTES'),
  src.indexOf('];', src.indexOf('const PUBLIC_ROUTES')),
);

test('/review is not public — the Review Center ships flag-gated inside Customize', () => {
  expect(publicRoutes).not.toContain("'/review'");
  expect(existsSync(resolve(import.meta.dir, 'app/[locale]/(app)/review'))).toBe(false);
});

test('token-gated entry points stay public', () => {
  // `/embed` was removed with the public transcript share (KRTX-2358); the
  // session embed is the authenticated session page behind its own CSP rule,
  // never a public route.
  for (const route of ["'/secret-intake'", "'/connect'", "'/share'"]) {
    expect(publicRoutes).toContain(route);
  }
  expect(publicRoutes).not.toContain("'/embed'");
});

test('middleware imports locale constants without bundling translation loaders', () => {
  expect(src).toContain("from '@/i18n/catalog.mjs'");
  expect(src).not.toContain("from '@/i18n/config'");
  expect(legalTermsRedirectSrc).toContain("from '@/i18n/catalog.mjs'");
  expect(legalTermsRedirectSrc).not.toContain("from '@/i18n/config'");
});

test('every supported public surface accepts an explicit locale prefix', async () => {
  const routes = [
    '/',
    '/about',
    '/careers',
    '/changelog',
    '/changelog/releases',
    '/changelog/releases/page/2',
    '/contact',
    '/working-session',
    '/de/working-session',
    '/design-system',
    '/developers',
    '/download',
    '/enterprise',
    '/compliance',
    '/legal',
    '/pricing',
    '/security',
    '/self-hosted',
    '/signup',
    '/use-cases',
    '/white-label',
  ];

  for (const route of routes) {
    const localizedPath = `/de${route === '/' ? '' : route}`;
    const response = await middleware(new NextRequest(`http://localhost:3000${localizedPath}`));
    // Pages live under app/[locale]: /de/pricing is already the internal path.
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      `http://localhost:3000${localizedPath}`,
    );
    expect(response.headers.get('x-locale')).toBe('de');
    expect(response.headers.get('x-middleware-request-x-locale')).toBe('de');
  }
});

// "Get started" lands on /signup signed out: it renders, keeps its query for
// the /auth handoff, and is never bounced to sign-in.
test('/signup is public and keeps its query', async () => {
  const response = await middleware(
    new NextRequest('http://localhost:3000/signup?returnUrl=%2Finvites%2Fabc&utm_source=pricing'),
  );
  expect(response.headers.get('location')).toBeNull();
  const rewrite = new URL(response.headers.get('x-middleware-rewrite')!);
  expect(rewrite.pathname).toBe('/en/signup');
  expect(rewrite.searchParams.get('returnUrl')).toBe('/invites/abc');
  expect(rewrite.searchParams.get('utm_source')).toBe('pricing');
});

// A self-host with the marketing site off has no product story to tell:
// /signup goes straight to /auth, query and all.
test('/signup forwards to /auth with its query when the landing page is disabled', async () => {
  const previous = process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE;
  process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE = 'true';
  try {
    for (const path of ['/signup?returnUrl=%2Finvites%2Fabc', '/de/signup?returnUrl=%2Finvites%2Fabc']) {
      const response = await middleware(new NextRequest(`http://localhost:3000${path}`));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('http://localhost:3000/auth?returnUrl=%2Finvites%2Fabc');
    }
  } finally {
    if (previous === undefined) delete process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE;
    else process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE = previous;
  }
});

// KRTX-3234: `skipTrailingSlashRedirect` left /pricing/ a 200 duplicate of
// /pricing. A NextURL clone re-adds the request's trailing slash, so the
// destination is built from a plain URL; otherwise /pricing/ redirects to itself.
test('a public page with a trailing slash redirects to the spelling without it', async () => {
  const cases: Array<[string, string]> = [
    ['/pricing/', 'http://localhost:3000/pricing'],
    ['/de/pricing/?utm_source=x', 'http://localhost:3000/de/pricing?utm_source=x'],
    ['/Pricing/', 'http://localhost:3000/pricing'],
    ['/de/', 'http://localhost:3000/de'],
  ];
  for (const [path, location] of cases) {
    const response = await middleware(new NextRequest(`http://localhost:3000${path}`));
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe(location);
  }
});

// /slack and /teams are marketing pages AND app prefixes: the auth flows
// under them (/cli/authorize, /slack/install, /slack/login/<token>,
// /teams/install, /teams/login/<token>) must stay signed-in only. The pages
// match the exact path; nothing under it becomes public.
test('surface pages are public, and the auth flows that share their slug are not', async () => {
  for (const path of ['/desktop', '/mobile', '/slack', '/teams', '/de/slack', '/de/teams']) {
    const response = await middleware(new NextRequest(`http://localhost:3000${path}`));
    expect(response.headers.get('x-middleware-rewrite')).toContain(path.startsWith('/de') ? path : `/en${path}`);
  }
  for (const path of ['/cli/authorize', '/slack/install', '/slack/login/tok', '/teams/install', '/teams/login/tok', '/discord/install']) {
    const response = await middleware(new NextRequest(`https://dev.kortix.com${path}`));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      `https://dev.kortix.com/auth?redirect=${encodeURIComponent(path)}`,
    );
  }
});

// The scroll stories are campaign pages: an ad click from a signed-out visitor
// must render the story, never bounce to /auth. A self-host with the landing
// page off does not serve them.
test('scroll stories are public, and a self-host without the landing page does not serve them', async () => {
  const response = await middleware(new NextRequest('http://localhost:3000/stories/go-home?utm_source=x'));
  expect(response.status).toBe(200);
  expect(response.headers.get('x-middleware-rewrite')).toContain('/en/stories/go-home');

  const previous = process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE;
  process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE = 'true';
  try {
    const selfHost = await middleware(new NextRequest('http://localhost:3000/stories/go-home'));
    expect(selfHost.headers.get('x-middleware-rewrite')).toBeNull();
    expect([307, 308]).toContain(selfHost.status);
  } finally {
    if (previous === undefined) delete process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE;
    else process.env.KORTIX_PUBLIC_DISABLE_LANDING_PAGE = previous;
  }
});
