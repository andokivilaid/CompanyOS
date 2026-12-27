import { config, KNOWN_PROVIDERS } from '../../config';
import type { ProviderName, SandboxProvider } from './contract';
import { E2BProvider } from './e2b';
import { PlatinumProvider } from './platinum';
import { ManagedPiProvider } from './managed-pi/provider';

export * from './contract';

const providers = new Map<ProviderName, SandboxProvider>();

/**
 * Narrows a stored provider string (the DB enum still holds `daytona`) to a
 * live provider name. A row on a removed provider returns false.
 */
export function isProviderName(name: string): name is ProviderName {
  // `managed_pi` counts while Managed PI is configured (kill switch or not): its
  // sessions can be read, stopped and removed. Unconfigured, a row on it is like
  // a removed provider's: settled locally, with no provider to ask.
  if (name === 'managed_pi') return config.isManagedPiConfigured();
  return (KNOWN_PROVIDERS as readonly string[]).includes(name);
}

export function getProvider(name: ProviderName): SandboxProvider {
  const existing = providers.get(name);
  if (existing) return existing;

  let provider: SandboxProvider;

  switch (name) {
    case 'platinum':
      if (!config.PLATINUM_API_KEY) {
        throw new Error('Platinum provider requires PLATINUM_API_KEY to be set.');
      }
      provider = new PlatinumProvider();
      break;
    case 'managed_pi':
      // Constructed whenever Managed PI is configured, the kill switch included:
      // the switch stops new use (selection, runsProvider), not cleanup.
      if (!config.isManagedPiConfigured()) {
        throw new Error('Managed PI is not configured here: it needs MANAGED_PI_API_URL and MANAGED_PI_API_KEY, or PLATINUM_API_URL and PLATINUM_API_KEY.');
      }
      provider = new ManagedPiProvider();
      break;
    case 'e2b':
      if (!config.E2B_API_KEY) {
        throw new Error('E2B provider requires E2B_API_KEY to be set.');
      }
      provider = new E2BProvider();
      break;
    default: {
      const exhaustive: never = name;
      throw new Error(`Unknown sandbox provider: ${exhaustive}`);
    }
  }

  providers.set(name, provider);
  return provider;
}

/**
 * Best-effort provider resolution for teardown paths. Returns null instead of
 * throwing when the provider cannot be constructed — its API key is unset
 * (the provider is disabled on this deployment) or the name is not a known
 * provider (a legacy runtime deployed on a provider this API has since removed,
 * such as a stored `daytona` row).
 *
 * Teardown code (App delete, stop, idle-reap, deploy supersede) must never fail
 * because a long-gone sandbox lived on a provider we can no longer reach: the
 * remote box is unreachable regardless, so the caller skips the remote call and
 * still completes the local state change (soft-delete, mark stopped, pause the
 * compute session). A live request path that genuinely needs the provider keeps
 * calling getProvider() and still gets the hard error.
 */
export function tryGetProvider(name: string): SandboxProvider | null {
  try {
    return getProvider(name as ProviderName);
  } catch {
    return null;
  }
}
