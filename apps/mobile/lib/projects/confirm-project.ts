/**
 * Does this user still have the open workspace? The server's lists decide
 * (`checkLastProject`). Two callers:
 * - the start screen opens the last workspace at once and confirms it in the
 *   background (`confirmProject`);
 * - the open workspace answers 403/404: a link to a deleted one, or the user
 *   was removed from it (`useLeaveMissingProject`). Without this the app sat
 *   in a nameless, empty workspace.
 */

import * as React from 'react';
import { useRouter } from 'expo-router';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';

import { log } from '@/lib/logger';
import { projectKeys } from '@/lib/projects/hooks';
import { checkLastProject } from '@/lib/projects/landing';
import {
  listAccounts,
  listProjectsForAccount,
  type KortixAccount,
  type KortixProject,
} from '@/lib/projects/projects-client';
import { useCurrentAccountStore } from '@/stores/current-account-store';
import { useLastProjectStore } from '@/stores/last-project-store';

/** `fresh`: ask the server even when the kept list still counts as fresh. */
export function fetchAccounts(queryClient: QueryClient, fresh = false): Promise<KortixAccount[]> {
  return queryClient.fetchQuery({
    queryKey: projectKeys.accounts,
    queryFn: () => listAccounts(),
    retry: false,
    ...(fresh ? { staleTime: 0 } : null),
  });
}

export function fetchProjects(queryClient: QueryClient, accountId: string, fresh = false): Promise<KortixProject[]> {
  return queryClient.fetchQuery({
    queryKey: projectKeys.projects(accountId),
    queryFn: () => listProjectsForAccount(accountId),
    retry: false,
    ...(fresh ? { staleTime: 0 } : null),
  });
}

/**
 * Listed: its account becomes the selected one, as when the start screen
 * resolved it. Gone: it is forgotten and the start screen resolves again;
 * resolves `true`. A failed list changes nothing (offline, the fetch waits for
 * the network). The verdict applies only while that workspace is still the
 * open one for this user: a switch or a sign-out in the meantime wins.
 */
export async function confirmProject(input: {
  queryClient: QueryClient;
  router: Pick<ReturnType<typeof useRouter>, 'replace'>;
  userId: string;
  projectId: string;
  fresh?: boolean;
}): Promise<boolean> {
  const { queryClient, router, userId, projectId, fresh } = input;
  try {
    const check = await checkLastProject({
      accounts: await fetchAccounts(queryClient, fresh),
      selectedAccountId: useCurrentAccountStore.getState().selectedAccountId,
      lastProjectId: projectId,
      listProjects: (accountId) => fetchProjects(queryClient, accountId, fresh),
    });
    // ProjectScreen remembers each project it opens; a sign-out forgets all.
    if (useLastProjectStore.getState().byUser[userId] !== projectId) return false;
    if (check.kind === 'listed') {
      useCurrentAccountStore.getState().setSelectedAccountId(check.accountId);
    } else if (check.kind === 'gone') {
      log.log(`🚀 → / (project ${projectId} is no longer listed)`);
      useLastProjectStore.getState().forget(userId);
      router.replace('/');
      return true;
    }
  } catch (err) {
    log.warn(
      '⚠️ [start] could not confirm the last project:',
      err instanceof Error ? err.message : err
    );
  }
  return false;
}

/** The open workspace was refused (`error` of `useProject`): confirm it, and leave when it is gone. */
export function useLeaveMissingProject(input: {
  userId: string | null | undefined;
  projectId: string | null | undefined;
  error: unknown;
  onLeave: () => void;
}): void {
  const { userId, projectId, error, onLeave } = input;
  const queryClient = useQueryClient();
  const router = useRouter();
  const onLeaveRef = React.useRef(onLeave);
  onLeaveRef.current = onLeave;
  const status = (error as { status?: unknown } | null | undefined)?.status;
  const refused = status === 403 || status === 404 || status === 410;
  React.useEffect(() => {
    if (!refused || !userId || !projectId) return;
    void confirmProject({ queryClient, router, userId, projectId, fresh: true }).then((left) => {
      if (left) onLeaveRef.current();
    });
  }, [refused, userId, projectId, queryClient, router]);
}
