/**
 * Unified Billing React Query Hooks
 *
 * Single hook for all billing data with proper invalidation
 */

import { useQuery } from '@tanstack/react-query';
import { getAccountState } from '@kortix/sdk';
import { type AccountState } from './api';

export type { AccountState };

// =============================================================================
// QUERY KEYS - Single key for all billing state
// =============================================================================

const accountStateKeys = {
  all: ['account-state'] as const,
  state: (accountId?: string) =>
    [...accountStateKeys.all, 'state', { accountId: accountId ?? null }] as const,
};

export const billingKeys = accountStateKeys;

// Don't retry on auth errors (401/403)
const shouldRetry = (failureCount: number, error: Error) => {
  const status = (error as { status?: unknown }).status;
  if (status === 401 || status === 403) return false;
  return failureCount < 2;
};

// =============================================================================
// MAIN HOOK - Single query for all billing data
// =============================================================================

interface UseAccountStateOptions {
  enabled?: boolean;
  staleTime?: number;
  refetchOnMount?: boolean;
  refetchOnWindowFocus?: boolean;
  /** Fetch a specific team account rather than the user's primary account. */
  accountId?: string;
}

/**
 * Unified hook for all account billing state.
 *
 * The data is cached for 10 minutes and only refetched when:
 * - A mutation occurs (upgrade, downgrade, purchase, etc.)
 * - User explicitly refreshes
 * - Agent run completes (credits deducted)
 */
export function useAccountState(options?: UseAccountStateOptions) {
  const enabled = options?.enabled ?? true;
  const accountId = options?.accountId;

  return useQuery<AccountState>({
    queryKey: accountStateKeys.state(accountId),
    // The SDK answers a 401 or a billing-disabled deployment with a default "no plan" state.
    // ponytail: mobile's AccountState still declares subscription.is_trial /
    // trial_status / trial_ends_at, which the API does not send; adopt the SDK's
    // AccountState type when those readers are cleaned up.
    queryFn: () => getAccountState({ accountId }) as unknown as Promise<AccountState>,
    enabled,
    staleTime: options?.staleTime ?? 1000 * 60 * 10, // 10 minutes
    gcTime: 1000 * 60 * 15, // 15 minutes
    refetchOnWindowFocus: options?.refetchOnWindowFocus ?? false,
    refetchOnMount: options?.refetchOnMount ?? false,
    refetchOnReconnect: true,
    retry: enabled ? shouldRetry : false,
  });
}
