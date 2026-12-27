'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getConfigVersion,
  listConfigVersions,
  restoreConfigVersion,
  revertConfigVersion,
  saveConfigChange,
  type ConfigChangeInput,
  type ConfigChangeResult,
  type ConfigRestoreInput,
  type ConfigRevertInput,
  type ConfigVersionList,
} from '../core/rest/projects-client/config-versions';
import { invalidateWorkspace } from './invalidate-project';
import { contract } from './query-contracts';
import { qk } from './query-keys';
import { changeRequestsKey } from './use-change-requests';

// Config versions (Config Volume Plan P4.6). People and agents both save
// versions, so the list is the `inventory` tier. A workspace that keeps its
// config in git answers 409 `config_volume_off`: pass `enabled: false` there.

type Id = string | null | undefined;

// The caller shows each coded refusal (`config_conflict`, `config_secret_detected`,
// …) in its own call-time `onError`; without a hook-level one, TanStack also
// runs the QueryClient's default mutation `onError`, a second, generic toast.
const callerShowsError = () => {};

/**
 * The config versions, newest first, as pages (`fetchNextPage` reads the
 * next one), plus `save`, `restore` and `revert`.
 *
 * - An applied change refreshes every read of the workspace: a config change
 *   can touch agents, skills, triggers and connectors.
 * - A change equal to the head (`noop`) refreshes nothing: no version was made.
 * - A held change refreshes the change requests only, where it waits for a
 *   person (`useChangeRequests`); the config did not change.
 * - A failed write refreshes every read of the workspace: a write that
 *   answered 503 may have landed. It is never retried for the same reason.
 * - A write without a workspace rejects and sends nothing.
 */
export function useConfigVersions(workspaceId: Id, options?: { limit?: number; enabled?: boolean }) {
  const queryClient = useQueryClient();
  const limit = options?.limit;

  const query = useInfiniteQuery({
    queryKey: qk.project.configVersionPages(workspaceId ?? '', limit),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
      listConfigVersions(workspaceId as string, { ...(limit != null ? { limit } : {}), ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ConfigVersionList) => last.next_cursor ?? undefined,
    enabled: !!workspaceId && (options?.enabled ?? true),
    ...contract('inventory'),
  });

  const written = async (result: ConfigChangeResult) => {
    if (result.status === 'held') {
      await queryClient.invalidateQueries({ queryKey: changeRequestsKey(workspaceId) });
      return;
    }
    if (!result.noop) await invalidateWorkspace(queryClient, workspaceId as string);
  };
  // The caller shows the coded refusal; a write that answered 503 may have landed, so every read is refreshed.
  const failed = async () => {
    callerShowsError();
    if (workspaceId) await invalidateWorkspace(queryClient, workspaceId);
  };
  const inWorkspace = <T,>(write: (id: string) => Promise<T>): Promise<T> =>
    workspaceId ? write(workspaceId) : Promise.reject(new Error('A config write needs a workspace: no workspace id was given.'));

  const save = useMutation({
    mutationFn: (input: ConfigChangeInput) => inWorkspace((id) => saveConfigChange(id, input)),
    retry: false,
    onError: failed,
    onSuccess: written,
  });

  const restore = useMutation({
    mutationFn: (input: ConfigRestoreInput) => inWorkspace((id) => restoreConfigVersion(id, input)),
    retry: false,
    onError: failed,
    onSuccess: written,
  });

  const revert = useMutation({
    mutationFn: (args: { versionId: string; input?: ConfigRevertInput }) =>
      inWorkspace((id) => revertConfigVersion(id, args.versionId, args.input)),
    retry: false,
    onError: failed,
    onSuccess: written,
  });

  return { ...query, save, restore, revert };
}

/** One config version with its files and its diff against its parent. A version never changes. */
export function useConfigVersion(workspaceId: Id, versionId: Id, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: qk.project.configVersion(workspaceId ?? '', versionId ?? ''),
    queryFn: () => getConfigVersion(workspaceId as string, versionId as string),
    enabled: !!workspaceId && !!versionId && (options?.enabled ?? true),
    ...contract('config'),
  });
}
