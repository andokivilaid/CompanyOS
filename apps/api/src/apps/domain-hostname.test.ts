import { describe, expect, test } from 'bun:test';

// A self-host on acme.com: its web app, API, Apps and previews are all under it.
process.env.INTERNAL_KORTIX_ENV = 'dev';
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.FRONTEND_URL = 'https://kortix.acme.com';
process.env.KORTIX_URL = 'https://api.kortix.acme.com';
process.env.KORTIX_APPS_BASE_DOMAIN = 'apps.kortix.acme.com';
delete process.env.KORTIX_APPS_LOCAL;

const { normalizeCustomHostname, isReservedHostname } = await import('./domain-hostname');

const hostname = (input: string) => {
  const checked = normalizeCustomHostname(input);
  return checked.ok ? checked.hostname : checked.code;
};

describe('custom domain hostnames', () => {
  test('what a person types becomes one stored hostname', () => {
    expect(hostname('App.Shop.example')).toBe('app.shop.example');
    expect(hostname('  https://app.shop.example/  ')).toBe('app.shop.example');
    expect(hostname('http://app.shop.example')).toBe('app.shop.example');
    expect(hostname('app.shop.example.')).toBe('app.shop.example');
    // An internationalized name is stored in its punycode form.
    expect(hostname('bücher.example')).toBe('xn--bcher-kva.example');
    // A root domain is a custom domain too.
    expect(hostname('shop.example')).toBe('shop.example');
  });

  test('anything that is not one public domain name is refused, with a reason', () => {
    for (const input of [
      '',
      'localhost',
      'shop',
      'app.shop.example/path',
      'app.shop.example:8443',
      '*.shop.example',
      'user@app.shop.example',
      'app shop.example',
      '203.0.113.7',
      '[2001:db8::1]',
      '-app.shop.example',
      'app.shop.123',
      'printer.local',
      'nas.internal',
      `${'a'.repeat(64)}.shop.example`,
    ]) {
      const checked = normalizeCustomHostname(input);
      expect(checked.ok).toBe(false);
      if (!checked.ok) {
        expect(checked.code).toBe('app_domain_invalid');
        expect(checked.message.length).toBeGreaterThan(10);
      }
    }
  });

  test("this deployment's own domains can never be connected: they would take over a Kortix host", () => {
    for (const input of ['acme.com', 'www.acme.com', 'kortix.acme.com', 'api.kortix.acme.com', 'dev-store-aaaaaaaaaaaaaaaa.apps.kortix.acme.com']) {
      expect(hostname(input)).toBe('app_domain_reserved');
      expect(isReservedHostname(input)).toBe(true);
    }
    // A name that only ends with the same letters is not under it.
    expect(hostname('notacme.com')).toBe('notacme.com');
    expect(isReservedHostname('notacme.com')).toBe(false);
  });
});
