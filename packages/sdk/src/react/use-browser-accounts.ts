'use client';

/**
 * Browser connector hooks — TanStack React Query hooks for a person's side of
 * Browser accounts (core/rest/projects-client/browser-accounts.ts):
 *   - useBrowserAccounts(projectId)              — the Browser accounts the caller can use or manage
 *   - useAddBrowserAccount(projectId)            — add one; answers the sign-in live view
 *   - useSignInBrowserAccount(projectId)         — reconnect one
 *   - useCompleteBrowserAccountSignIn(projectId) — Done: save the sign-in
 *   - useCancelBrowserAccountSignIn(projectId)   — close the sign-in window
 *   - useUpdateBrowserAccountSettings(projectId) — change its browser settings (apply at the next open)
 *   - useRemoveBrowserAccount(projectId)         — disconnect one
 * Every write refreshes the Browser accounts and the workspace's account list.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  addBrowserAccount,
  cancelBrowserAccountSignIn,
  completeBrowserAccountSignIn,
  listBrowserAccounts,
  removeBrowserAccount,
  signInBrowserAccount,
  updateBrowserAccountSettings,
  type AddBrowserAccountInput,
  type BrowserSettingsInput,
} from '../core/rest/projects-client';

export const browserAccountKeys = {
  all: ['browser-accounts'] as const,
  list: (projectId: string) => [...browserAccountKeys.all, projectId] as const,
};

/** The caller's Browser accounts. Polls every 10 s while one is in use, so its state and usage stay current. */
export function useBrowserAccounts(projectId: string | null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: browserAccountKeys.list(projectId ?? ''),
    queryFn: () => listBrowserAccounts(projectId!),
    enabled: Boolean(projectId) && options.enabled !== false,
    staleTime: 5_000,
    refetchInterval: (query) => ((query.state.data?.accounts ?? []).some((a) => a.in_use) ? 10_000 : false),
    refetchIntervalInBackground: false,
  });
}

function useInvalidate(projectId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: browserAccountKeys.list(projectId) });
    void queryClient.invalidateQueries({ queryKey: ['connections', projectId] });
  };
}

export function useAddBrowserAccount(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({ mutationFn: (input: AddBrowserAccountInput) => addBrowserAccount(projectId, input), onSuccess: invalidate });
}

export function useSignInBrowserAccount(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({ mutationFn: (connectionId: string) => signInBrowserAccount(projectId, connectionId), onSuccess: invalidate });
}

export function useCompleteBrowserAccountSignIn(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({ mutationFn: (connectionId: string) => completeBrowserAccountSignIn(projectId, connectionId), onSuccess: invalidate });
}

export function useCancelBrowserAccountSignIn(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({ mutationFn: (connectionId: string) => cancelBrowserAccountSignIn(projectId, connectionId), onSettled: invalidate });
}

export function useUpdateBrowserAccountSettings(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({
    mutationFn: ({ connectionId, settings }: { connectionId: string; settings: BrowserSettingsInput }) =>
      updateBrowserAccountSettings(projectId, connectionId, settings),
    onSuccess: invalidate,
  });
}

export function useRemoveBrowserAccount(projectId: string) {
  const invalidate = useInvalidate(projectId);
  return useMutation({ mutationFn: (connectionId: string) => removeBrowserAccount(projectId, connectionId), onSuccess: invalidate });
}
