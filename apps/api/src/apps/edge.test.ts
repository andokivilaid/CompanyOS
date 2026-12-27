import { describe, expect, test } from 'bun:test';

// hostnames.ts reads config at import time; pin the env the same way
// hostnames.test.ts does so resolveAppHost matches a known base domain + env.
process.env.INTERNAL_KORTIX_ENV = 'dev';
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.FRONTEND_URL = 'https://app.example.com';
process.env.KORTIX_APPS_BASE_DOMAIN = 'apps.acme.com';

const { appTlsCheckStatus } = await import('./edge');

const ROUTE_KEY = 'aaaaaaaaaaaaaaaa';
const VALID_HOST = `dev-store-${ROUTE_KEY}.apps.acme.com`;
// A well-formed App host whose route key has no App row.
const UNKNOWN_HOST = 'dev-store-bbbbbbbbbbbbbbbb.apps.acme.com';

// The exact host labels this deployment serves: the App's own host under its
// current slug, and the one named service its active release declares.
const SERVED = new Set([`dev-store-${ROUTE_KEY}`, `dev-store-${ROUTE_KEY}--api`]);
const appExists = async (label: string) => (SERVED.has(label) ? 'acct-1' : null);
// Every new name fits the week's budget here; certificate-names.ts has its own tests.
const names: string[] = [];
const approve = async (name: { hostname: string }) => {
  names.push(name.hostname);
  return true;
};

describe('appTlsCheckStatus (on-demand-TLS gate decision)', () => {
  test('200 for a real, resolvable App host', async () => {
    expect(await appTlsCheckStatus(VALID_HOST, appExists, approve)).toBe(200);
  });

  test('403 for a hostname that is not an App host shape', async () => {
    expect(await appTlsCheckStatus('evil.example.com', appExists, approve)).toBe(403);
    // Right shape, wrong base domain — still 403 (never issue on a domain this
    // deployment does not serve).
    expect(await appTlsCheckStatus(`dev-store-${ROUTE_KEY}.apps.kortix.com`, appExists, approve)).toBe(403);
    // Missing / empty domain.
    expect(await appTlsCheckStatus(undefined, appExists, approve)).toBe(403);
    expect(await appTlsCheckStatus('', appExists, approve)).toBe(403);
  });

  test('404 for an App-shaped host with no matching App', async () => {
    expect(await appTlsCheckStatus(UNKNOWN_HOST, appExists, approve)).toBe(404);
  });

  test('one route key stands for its served hosts only: never another slug or an undeclared service', async () => {
    expect(await appTlsCheckStatus(`dev-store-${ROUTE_KEY}--api.apps.acme.com`, appExists, approve)).toBe(200);
    expect(await appTlsCheckStatus(`DEV-STORE-${ROUTE_KEY.toUpperCase()}.APPS.ACME.COM.`, appExists, approve)).toBe(200);
    expect(await appTlsCheckStatus(`dev-shop-${ROUTE_KEY}.apps.acme.com`, appExists, approve)).toBe(404);
    expect(await appTlsCheckStatus(`dev-store-${ROUTE_KEY}--zzz.apps.acme.com`, appExists, approve)).toBe(404);
  });

  test('the budget sees one spelling per host, and only for a served host', async () => {
    names.length = 0;
    await appTlsCheckStatus(`DEV-STORE-${ROUTE_KEY.toUpperCase()}.APPS.ACME.COM.`, appExists, approve);
    await appTlsCheckStatus(UNKNOWN_HOST, appExists, approve);
    expect(names).toEqual([VALID_HOST]);
    expect(await appTlsCheckStatus(VALID_HOST, appExists, async () => false)).toBe(404);
  });
});

