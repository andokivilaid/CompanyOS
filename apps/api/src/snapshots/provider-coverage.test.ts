import { describe, expect, test } from 'bun:test';
import { KNOWN_PROVIDERS } from '../config';
import {
  enabledTemplateBuildProviders,
  observeTemplateProviderCoverage,
  resolveConfiguredProjectProviderPin,
  resolveRoutedTemplateState,
  SANDBOX_TEMPLATE_PROVIDERS,
} from './provider-coverage';

describe('sandbox template provider coverage', () => {
  test('every canonical provider is registered as a template-build provider (parity guard)', () => {
    // Adding a provider to KNOWN_PROVIDERS without wiring it in here fails
    // loudly instead of silently under-covering it.
    expect([...SANDBOX_TEMPLATE_PROVIDERS]).toEqual([...KNOWN_PROVIDERS]);
    expect([...SANDBOX_TEMPLATE_PROVIDERS]).toEqual(['platinum', 'e2b']);
  });

  test('synchronizes reusable templates to every enabled provider regardless of routing pins', () => {
    expect(enabledTemplateBuildProviders({
      allowed: ['e2b', 'platinum'],
      isEnabled: () => true,
    })).toEqual(['platinum', 'e2b']);
    expect(enabledTemplateBuildProviders({
      allowed: ['platinum'],
      isEnabled: (provider) => provider !== 'platinum',
    })).toEqual([]);
    expect(enabledTemplateBuildProviders({
      allowed: [],
      isEnabled: () => true,
    })).toEqual([]);
    // A removed provider's entry (`daytona`) is never a build provider.
    expect(enabledTemplateBuildProviders({
      allowed: ['daytona', 'platinum', 'e2b'],
      isEnabled: () => true,
    })).toEqual(['platinum', 'e2b']);
  });

  test.each([
    ['building', 'building', false],
    ['active', 'ready', true],
    ['build_failed', 'failed', false],
    ['missing', 'not_built', false],
  ] as const)('observes the current image on every provider: %s reads as %s', async (state, status, launchReady) => {
    const calls: string[] = [];

    const result = await observeTemplateProviderCoverage('kortix-default-current', {
      isProviderEnabled: () => true,
      getProvider: (provider) => ({
        getSnapshotState: async (snapshotName: string) => {
          calls.push(`${provider}:${snapshotName}`);
          return state;
        },
      }),
      now: () => new Date('2026-07-13T12:00:00.000Z'),
    });

    expect(calls).toEqual(['platinum:kortix-default-current', 'e2b:kortix-default-current']);
    expect(result.map(({ provider, status, launch_ready, observed_at }) => ({ provider, status, launch_ready, observed_at })))
      .toEqual(SANDBOX_TEMPLATE_PROVIDERS.map((provider) => (
        { provider, status, launch_ready: launchReady, observed_at: '2026-07-13T12:00:00.000Z' }
      )));
  });

  test.each(['active', 'missing', 'building', 'unknown', 'build_failed', 'removing'] as const)(
    'Automatic and a Platinum pin both report the Platinum state %s', (state) => {
      const coverage = [{ provider: 'platinum', available: true, state }] as const;
      expect(resolveRoutedTemplateState(coverage, null)).toBe(state);
      expect(resolveRoutedTemplateState(coverage, 'platinum')).toBe(state);
    },
  );

  test('a disabled provider is unavailable: Automatic reports missing, a pin reports unknown', async () => {
    const result = await observeTemplateProviderCoverage('snapshot', {
      isProviderEnabled: () => false,
      getProvider: () => ({ getSnapshotState: async () => 'active' }),
      now: () => new Date('2026-07-13T12:00:00.000Z'),
    });

    expect(result).toEqual(SANDBOX_TEMPLATE_PROVIDERS.map((provider) => ({
      provider,
      available: false,
      snapshot_name: 'snapshot',
      state: null,
      status: 'unavailable',
      launch_ready: false,
      observed_at: null,
    })));
    expect(resolveRoutedTemplateState(result, null)).toBe('missing');
    expect(resolveRoutedTemplateState(result, 'platinum')).toBe('unknown');
  });

  test('provider probe failures stay unknown rather than claiming not built', async () => {
    const result = await observeTemplateProviderCoverage('snapshot', {
      isProviderEnabled: () => true,
      getProvider: () => ({ getSnapshotState: async () => { throw new Error('timeout'); } }),
      now: () => new Date('2026-07-13T12:00:00.000Z'),
    });

    expect(result).toHaveLength(SANDBOX_TEMPLATE_PROVIDERS.length);
    expect(result.every((item) => item.status === 'unknown')).toBe(true);
    expect(result.every((item) => item.state === null)).toBe(true);
    expect(resolveRoutedTemplateState(result, null)).toBe('unknown');
  });

  test('bounds a hung provider observation and reports unknown', async () => {
    const result = await observeTemplateProviderCoverage('snapshot', {
      isProviderEnabled: (provider) => provider === 'platinum',
      getProvider: () => ({ getSnapshotState: () => new Promise(() => {}) }),
      now: () => new Date('2026-07-13T12:00:00.000Z'),
      observationTimeoutMs: 5,
    });

    expect(result.find((item) => item.provider === 'platinum')).toMatchObject({
      status: 'unknown',
      state: null,
      launch_ready: false,
    });
  });

  test('retains a valid configured pin for presentation while unavailable; a removed provider pin is dropped', () => {
    expect(resolveConfiguredProjectProviderPin({ default_sandbox_provider: 'platinum' }))
      .toBe('platinum');
    expect(resolveConfiguredProjectProviderPin({ default_sandbox_provider: 'managed' }))
      .toBeNull();
    // A pin on a removed provider is no longer valid.
    expect(resolveConfiguredProjectProviderPin({ default_sandbox_provider: 'daytona' }))
      .toBeNull();
    expect(resolveConfiguredProjectProviderPin({ default_sandbox_provider: 'e2b' }))
      .toBe('e2b');
    expect(resolveConfiguredProjectProviderPin(null)).toBeNull();
    expect(resolveRoutedTemplateState([
      { provider: 'platinum', available: false, state: null },
    ], 'platinum')).toBe('unknown');
  });
});
