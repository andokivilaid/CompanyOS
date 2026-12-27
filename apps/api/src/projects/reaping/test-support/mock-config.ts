import * as realConfig from '../../../config';

/** Preserve config exports while overriding settings for reaping tests. */
export function mockConfigModule(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    ...realConfig,
    config: {
      KORTIX_SANDBOX_AUTOSTOP_MINUTES: 15,
      ALLOWED_SANDBOX_PROVIDERS: ['platinum'],
      // The real helpers' answers for a box provider (Managed PI is not configured here).
      runsProvider(this: { ALLOWED_SANDBOX_PROVIDERS: string[] }, name: string) {
        return this.ALLOWED_SANDBOX_PROVIDERS.includes(name);
      },
      canRemoveOnProvider(this: { ALLOWED_SANDBOX_PROVIDERS: string[] }, name: string) {
        return this.ALLOWED_SANDBOX_PROVIDERS.includes(name);
      },
      ...overrides,
    },
    SANDBOX_VERSION: 'test',
    KNOWN_PROVIDERS: ['platinum'],
    // Same arity and filtering as the real `(raw, fallback = ['platinum'])`:
    // a removed provider entry (`daytona`, `e2b`) is ignored. A zero-arg stub
    // silently ignores both arguments, so a suite that comes to depend on the
    // fallback would pass here and behave differently against real config.
    parseAllowedProviders: (raw: string, fallback: string[] = ['platinum']) => {
      const valid = raw
        ? raw.split(',').map((p) => p.trim().toLowerCase()).filter((p) => p === 'platinum')
        : [];
      return valid.length > 0 ? [...new Set(valid)] : fallback;
    },
    PLATFORM_FEE_MARKUP: 0.1,
    getToolCost: () => 0,
  };
}
