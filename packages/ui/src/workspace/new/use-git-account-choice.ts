'use client';

import { getManagedGitBackend } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';

import { MANAGED_GIT_BACKEND_KEY } from '../../access/iam/managed-git-notice';
import { showGitAccountChoice } from './repository-options';

/**
 * Whether this instance offers a git account choice on create
 * (`showGitAccountChoice`), read from the managed backend status.
 *
 * The first-workspace forms (the `/workspaces` chooser and the CLI sign-in)
 * show "More options" only when this is true: with managed git, the full
 * form at `/workspaces/new` adds nothing the inline form lacks but an icon.
 * Same query key as `AdvancedFields`, so opening `/workspaces/new` after the
 * chooser hits a warm cache.
 */
export function useGitAccountChoiceShown(): boolean {
  const managedQuery = useQuery({
    queryKey: MANAGED_GIT_BACKEND_KEY,
    queryFn: () => getManagedGitBackend(),
    staleTime: 60_000,
    retry: false,
  });
  return showGitAccountChoice({
    loading: managedQuery.isLoading,
    configured: managedQuery.data?.configured ?? false,
  });
}
