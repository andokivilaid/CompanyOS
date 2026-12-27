/**
 * ALLOWED_SANDBOX_PROVIDERS after the Daytona removal (2026-12).
 *
 * A deployment secret can still name `daytona` after the deploy that removed
 * it: the secret is edited later. The API must boot on the providers it still
 * runs, with one warning per removed name, and never fail on it.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

process.env.ALLOWED_SANDBOX_PROVIDERS = 'platinum';
const { KNOWN_PROVIDERS, parseAllowedProviders } = await import('../config');

let warn: ReturnType<typeof spyOn<Console, 'warn'>>;
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

describe('parseAllowedProviders', () => {
  test('platinum and e2b are the known providers', () => {
    expect([...KNOWN_PROVIDERS]).toEqual(['platinum', 'e2b']);
  });

  test('a leftover daytona entry is ignored with one warning; platinum stays', () => {
    expect(parseAllowedProviders('platinum,daytona')).toEqual(['platinum']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('Sandbox provider "daytona" in ALLOWED_SANDBOX_PROVIDERS was removed - ignored');

    // Once per process: a second parse of the same setting says nothing.
    expect(parseAllowedProviders('daytona,platinum')).toEqual(['platinum']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('a setting that names only removed providers falls back to platinum', () => {
    expect(parseAllowedProviders('daytona')).toEqual(['platinum']);
    expect(parseAllowedProviders('E2B , Daytona')).toEqual(['e2b']);
    expect(parseAllowedProviders('daytona', [])).toEqual([]);
  });

  test('an unknown name gets the unknown-provider warning, not the removed one', () => {
    expect(parseAllowedProviders('platinum,not-a-provider')).toEqual(['platinum']);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('Unknown sandbox provider "not-a-provider"');
  });
});
