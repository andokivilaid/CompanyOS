import { test, expect, describe } from 'bun:test';
import {
  euBoundarySandboxRefusal,
  euBoundarySessionProvider,
  nextFailoverProvider,
  resolveSessionProvider,
  sessionProviderIsLocked,
} from './provider-precedence';

// Per-project sandbox-provider override — precedence unit test. Deterministic:
// `allowed` + `isEnabled` are injected (they model config.ALLOWED_SANDBOX_PROVIDERS
// + config.isProviderEnabled), so no env/DB. Precedence under test:
//   explicit request › per-project pin (if enabled) › fallback (weighted balancer).
// Platinum is the only provider. A stored pin or request that names a removed
// provider (Daytona, E2B) is never enabled: config.isProviderEnabled is false.
const ALLOWED = ['platinum'] as const;
const platinumEnabled = (p: string) => p === 'platinum';
const noneEnabled = (_p: string) => false;

describe('resolveSessionProvider (per-project provider override)', () => {
  test('explicit request wins over a stored pin + is used verbatim', () => {
    expect(
      resolveSessionProvider({ requested: 'platinum', projectPin: 'daytona', allowed: ALLOWED, isEnabled: platinumEnabled }),
    ).toEqual({ provider: 'platinum' });
  });

  test('explicit request not in ALLOWED → badRequest (becomes 400 upstream)', () => {
    expect(
      resolveSessionProvider({ requested: 'gcp', projectPin: null, allowed: ALLOWED, isEnabled: platinumEnabled }),
    ).toEqual({ badRequest: 'gcp' });
  });

  test.each(['daytona', 'e2b'])('an explicit request for the removed provider %s → badRequest', (provider) => {
    expect(
      resolveSessionProvider({ requested: provider, projectPin: null, allowed: ALLOWED, isEnabled: platinumEnabled }),
    ).toEqual({ badRequest: provider });
  });

  test('per-project pin is used when set + enabled + no explicit request', () => {
    expect(
      resolveSessionProvider({ requested: null, projectPin: 'platinum', allowed: ALLOWED, isEnabled: platinumEnabled }),
    ).toEqual({ provider: 'platinum' });
  });

  test('pin BYPASSES distribution weights — the gate is enabled(allowed+key), NOT weight', () => {
    // platinum allowed+enabled but (hypothetically) weight-0 in the distribution;
    // the pin still wins. The helper never consults weights — that is the feature.
    expect(
      resolveSessionProvider({
        requested: null,
        projectPin: 'platinum',
        allowed: ALLOWED,
        isEnabled: platinumEnabled,
      }),
    ).toEqual({ provider: 'platinum' });
  });

  test.each(['daytona', 'e2b'])('a pin to the removed provider %s is ignored → fallback, so the project runs on Platinum', (provider) => {
    expect(
      resolveSessionProvider({ requested: null, projectPin: provider, allowed: ALLOWED, isEnabled: platinumEnabled }),
    ).toEqual({ fallback: true });
  });

  test('pin allowed but keyless (isEnabled=false) → fallback, never a hard create failure', () => {
    expect(
      resolveSessionProvider({ requested: null, projectPin: 'platinum', allowed: ALLOWED, isEnabled: noneEnabled }),
    ).toEqual({ fallback: true });
  });

  test('no request + no pin → fallback (weighted balancer runs)', () => {
    expect(
      resolveSessionProvider({ requested: null, projectPin: null, allowed: ALLOWED, isEnabled: platinumEnabled }),
    ).toEqual({ fallback: true });
  });
});

// ── Provider failover reachability ──────────────────────────────────────────
// Regression guard for the 2026-08-26 incident: `provider_fallback` was ON in
// production, yet 654 sessions died on a provider at capacity and NOT ONE
// handed off. Cause: createProjectSession passed the weighted balancer's pick
// down as `provider`, and the provisioner read any provider as "explicitly
// selected", making its failover branch dead code for every project session.
describe('sessionProviderIsLocked', () => {
  test('an explicit request locks the provider — never override the caller', () => {
    expect(
      sessionProviderIsLocked(
        resolveSessionProvider({ requested: 'platinum', projectPin: null, allowed: ALLOWED, isEnabled: platinumEnabled }),
      ),
    ).toBe(true);
  });

  test('an enabled per-project pin locks the provider', () => {
    expect(
      sessionProviderIsLocked(
        resolveSessionProvider({ requested: null, projectPin: 'platinum', allowed: ALLOWED, isEnabled: platinumEnabled }),
      ),
    ).toBe(true);
  });

  test('the weighted balancer pick is NOT locked — failover must stay reachable', () => {
    expect(
      sessionProviderIsLocked(
        resolveSessionProvider({ requested: null, projectPin: null, allowed: ALLOWED, isEnabled: platinumEnabled }),
      ),
    ).toBe(false);
  });

  test('a pin to a removed provider degrades to the balancer, so it does NOT lock', () => {
    expect(
      sessionProviderIsLocked(
        resolveSessionProvider({
          requested: null,
          projectPin: 'daytona',
          allowed: ALLOWED,
          isEnabled: platinumEnabled,
        }),
      ),
    ).toBe(false);
  });
});

describe('nextFailoverProvider', () => {
  // Platinum is the only allowed provider, so an unlocked, first-attempt,
  // admin-enabled failover still has no other provider to hand off to.
  test('Platinum as the only allowed provider has nowhere to fail over to', () => {
    expect(
      nextFailoverProvider({
        providerLocked: false,
        fallbackAttempted: false,
        fallbackEnabled: true,
        current: 'platinum',
        allowed: ALLOWED,
      }),
    ).toBeNull();
  });
});

// EU data boundary (accounts/data-boundary.ts): only Platinum's home region is
// in the EU, so a boundary account's session runs there or not at all.
describe('EU data boundary provider and region', () => {
  const pick = (requested: string | null, projectPin: string | null) =>
    resolveSessionProvider({ requested, projectPin, allowed: ALLOWED, isEnabled: platinumEnabled });

  test('a balancer pick becomes Platinum', () => {
    expect(euBoundarySessionProvider(pick(null, null), platinumEnabled)).toEqual({ provider: 'platinum' });
  });

  test('an explicitly requested Daytona never reaches the boundary: session create refuses it with a 400 first', () => {
    expect(pick('daytona', null)).toEqual({ badRequest: 'daytona' });
  });

  test('a locked pick of any provider other than Platinum is refused, never rerouted', () => {
    expect(euBoundarySessionProvider({ provider: 'daytona' }, platinumEnabled)).toEqual({ refused: true });
  });

  test('a Daytona pin is ignored as without the boundary: Platinum', () => {
    expect(euBoundarySessionProvider(pick(null, 'daytona'), platinumEnabled)).toEqual({ provider: 'platinum' });
  });

  test('Platinum not enabled on the deployment ⇒ refused', () => {
    expect(euBoundarySessionProvider(pick(null, null), noneEnabled)).toEqual({ refused: true });
  });

  test('the provisioning backstop: Platinum home region only', () => {
    expect(euBoundarySandboxRefusal({ provider: 'platinum', location: undefined })).toBeNull();
    expect(euBoundarySandboxRefusal({ provider: 'platinum', location: 'us-east' })).toBe('sandbox_region');
    expect(euBoundarySandboxRefusal({ provider: 'daytona', location: undefined })).toBe('sandbox_provider');
  });
});
