/**
 * React-query hooks for the Account Settings surface.
 */

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getAccount,
  probeEffectivePermissions,
  type PermissionProbeInput,
} from './accounts-client';

const accountKeys = {
  account: (id: string | null | undefined) => ['account', id] as const,
  capabilities: (id: string | null | undefined, userId: string | null | undefined) =>
    ['account-capabilities', id, userId] as const,
};

export function useAccount(accountId: string | null) {
  return useQuery({
    queryKey: accountKeys.account(accountId),
    queryFn: () => getAccount(accountId!),
    enabled: !!accountId,
    staleTime: 30_000,
  });
}

/** The capabilities the Account Settings UI gates on, derived from the IAM
 *  engine in a single batch probe. */
const CAPABILITY_ACTIONS = [
  'account.write',
  'account.delete',
  'member.invite',
  'member.remove',
  'member.update',
  'group.create',
  'audit.read',
] as const;

export type AccountCapability = (typeof CAPABILITY_ACTIONS)[number];

export function useAccountCapabilities(accountId: string | null, userId: string | null) {
  const probes: PermissionProbeInput[] = useMemo(() => CAPABILITY_ACTIONS.map((action) => ({ action })), []);
  const query = useQuery({
    queryKey: accountKeys.capabilities(accountId, userId),
    queryFn: () => probeEffectivePermissions(accountId!, userId!, probes),
    enabled: !!accountId && !!userId,
    staleTime: 5 * 60_000,
  });
  const can = useMemo(() => {
    const map = {} as Record<AccountCapability, boolean>;
    for (const a of CAPABILITY_ACTIONS) map[a] = false;
    for (const r of query.data ?? []) {
      if ((CAPABILITY_ACTIONS as readonly string[]).includes(r.action)) {
        map[r.action as AccountCapability] = r.allowed;
      }
    }
    return map;
  }, [query.data]);
  return { can, isLoading: query.isLoading };
}
