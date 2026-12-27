import { describe, expect, test } from 'bun:test';

import { parseRuntimeEnv } from './env-schema';

const REQUIRED = {
  SUPABASE_URL: 'http://localhost:54321',
  SUPABASE_ANON_KEY: 'anon-key',
  BACKEND_URL: 'http://localhost:8008/v1',
};

// Self-host configuration flag: KORTIX_PUBLIC_DISABLE_LANDING_PAGE. Defaults
// to false (a fresh self-host or cloud deployment has the landing page on)
// and is a boolean by the time it reaches this schema — env-config.ts /
// public-env-server.ts already did the `=== 'true'` coercion.
describe('parseRuntimeEnv — self-host configuration flags', () => {
  test('DISABLE_LANDING_PAGE defaults to false', () => {
    const env = parseRuntimeEnv(REQUIRED);
    expect(env.DISABLE_LANDING_PAGE).toBe(false);
  });

  test('flips on when explicitly true', () => {
    const env = parseRuntimeEnv({
      ...REQUIRED,
      DISABLE_LANDING_PAGE: true,
    });
    expect(env.DISABLE_LANDING_PAGE).toBe(true);
  });

  test('BILLING_ENABLED still defaults false, unaffected by the new flag', () => {
    const env = parseRuntimeEnv(REQUIRED);
    expect(env.BILLING_ENABLED).toBe(false);
  });
});
// CLOUD-ONLY: Kortix's own managed model lineup ("Managed · Included with
// your plan") must never appear on a self-host by default. Mirrors the
// backend's KORTIX_MANAGED_PROVIDER_ENABLED.
describe('parseRuntimeEnv — MANAGED_PROVIDER_ENABLED', () => {
  test('defaults false (self-host)', () => {
    const env = parseRuntimeEnv(REQUIRED);
    expect(env.MANAGED_PROVIDER_ENABLED).toBe(false);
  });

  test('flips on when Kortix Cloud sets it true', () => {
    const env = parseRuntimeEnv({ ...REQUIRED, MANAGED_PROVIDER_ENABLED: true });
    expect(env.MANAGED_PROVIDER_ENABLED).toBe(true);
  });
});

// Self-host account-creation restriction: KORTIX_PUBLIC_RESTRICT_ACCOUNT_CREATION.
// Defaults false (cloud is unaffected); the self-host CLI sets it explicitly
// via SHARED_FEATURE_FLAG_DEFAULTS.
describe('parseRuntimeEnv — RESTRICT_ACCOUNT_CREATION', () => {
  test('defaults to false', () => {
    const env = parseRuntimeEnv(REQUIRED);
    expect(env.RESTRICT_ACCOUNT_CREATION).toBe(false);
  });

  test('flips on when explicitly true', () => {
    const env = parseRuntimeEnv({ ...REQUIRED, RESTRICT_ACCOUNT_CREATION: true });
    expect(env.RESTRICT_ACCOUNT_CREATION).toBe(true);
  });
});

// The page reads the config the server serialized, so both sides run these checks.
describe('parseRuntimeEnv — checks and defaults', () => {
  test('an undefined value takes the default, as an absent one does', () => {
    const env = parseRuntimeEnv({ ...REQUIRED, CONNECTORS_ENABLED: undefined, AUTH_METHODS: undefined });
    expect(env.CONNECTORS_ENABLED).toBe(true);
    expect(env.AUTH_METHODS).toBe('magic,password');
    expect(env.APP_URL).toBe('http://localhost:3000');
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  test('an explicit empty string is a value, not a default', () => {
    expect(parseRuntimeEnv({ ...REQUIRED, AUTH_METHODS: '' }).AUTH_METHODS).toBe('');
  });

  test('accepts root-relative SUPABASE_URL and BACKEND_URL (same-origin proxy)', () => {
    const env = parseRuntimeEnv({ ...REQUIRED, SUPABASE_URL: '/supabase', BACKEND_URL: '/v1' });
    expect([env.SUPABASE_URL, env.BACKEND_URL]).toEqual(['/supabase', '/v1']);
  });

  test('trims APP_URL: links are built by appending to it', () => {
    expect(parseRuntimeEnv({ ...REQUIRED, APP_URL: ' https://kortix.example ' }).APP_URL).toBe('https://kortix.example');
  });

  test.each([
    ['SUPABASE_URL', undefined],
    ['SUPABASE_URL', 'ftp://files.example.com'],
    ['BACKEND_URL', 'not a url'],
    ['BACKEND_URL', 'javascript:alert(1)'],
    ['SUPABASE_ANON_KEY', ''],
    ['APP_URL', 'kortix'],
  ])('refuses %s = %p and names it', (key, value) => {
    expect(() => parseRuntimeEnv({ ...REQUIRED, [key]: value })).toThrow(key);
  });
});
