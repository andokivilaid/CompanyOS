'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { confirmGitSyncDeletes, getGitSync, runGitSync, setGitSyncEnabled } from '../core/rest/projects-client/git-sync';
import { contract } from './query-contracts';
import { qk } from './query-keys';

type Id = string | null | undefined;

// As `useConfigExport`: the caller shows each coded refusal in its own
// call-time `onError`; a hook-level one keeps the QueryClient's default toast away.
const callerShowsError = () => {};

/**
 * GitHub sync of a workspace: its state, plus `setEnabled`, `run` (sync now)
 * and `confirmDeletes` (a large delete, by its `digest`). A write refreshes
 * the sync and the git export whether it answered or failed, and never
 * retries. A write without a workspace rejects and sends nothing. A workspace
 * that keeps its config in git answers 409 `config_volume_off`: pass
 * `enabled: false` there.
 */
export function useGitSync(workspaceId: Id, options?: { enabled?: boolean }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: qk.project.gitSync(workspaceId ?? ''),
    queryFn: () => getGitSync(workspaceId as string),
    enabled: !!workspaceId && (options?.enabled ?? true),
    ...contract('inventory'),
  });
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: qk.project.gitSync(workspaceId ?? '') }),
      queryClient.invalidateQueries({ queryKey: qk.project.configExport(workspaceId ?? '') }),
    ]);
  const inWorkspace = <T,>(write: (id: string) => Promise<T>): Promise<T> =>
    workspaceId ? write(workspaceId) : Promise.reject(new Error('GitHub sync needs a workspace: no workspace id was given.'));
  const write = { retry: false, onError: callerShowsError, onSettled: refresh } as const;

  const setEnabled = useMutation({ mutationFn: (enabled: boolean) => inWorkspace((id) => setGitSyncEnabled(id, enabled)), ...write });
  const run = useMutation({ mutationFn: () => inWorkspace((id) => runGitSync(id)), ...write });
  const confirmDeletes = useMutation({ mutationFn: (digest: string) => inWorkspace((id) => confirmGitSyncDeletes(id, digest)), ...write });

  return { ...query, setEnabled, run, confirmDeletes };
}
