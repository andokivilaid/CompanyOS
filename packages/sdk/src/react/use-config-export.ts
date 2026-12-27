'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getConfigExport, runConfigExport, setConfigExportPaused } from '../core/rest/projects-client/config-export';
import { contract } from './query-contracts';
import { qk } from './query-keys';

type Id = string | null | undefined;

// The caller shows each coded refusal (`config_export_paused`, …) in its own
// call-time `onError`; without a hook-level one, TanStack also runs the
// QueryClient's default mutation `onError`, a second, generic toast.
const callerShowsError = () => {};

/**
 * The git export of the config (Config Volume Plan P7.2): what it did last
 * and whether it is paused, plus `run` (export now) and `setPaused`. A write
 * refreshes the export whether it answered or failed, and never retries.
 * A write without a workspace rejects and sends nothing. A workspace that
 * keeps its config in git answers 409 `config_volume_off`: pass
 * `enabled: false` there.
 */
export function useConfigExport(workspaceId: Id, options?: { enabled?: boolean }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: qk.project.configExport(workspaceId ?? ''),
    queryFn: () => getConfigExport(workspaceId as string),
    enabled: !!workspaceId && (options?.enabled ?? true),
    ...contract('inventory'),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: qk.project.configExport(workspaceId ?? '') });
  const inWorkspace = <T,>(write: (id: string) => Promise<T>): Promise<T> =>
    workspaceId ? write(workspaceId) : Promise.reject(new Error('The git export needs a workspace: no workspace id was given.'));

  const run = useMutation({
    mutationFn: () => inWorkspace((id) => runConfigExport(id)),
    retry: false,
    onError: callerShowsError,
    onSettled: refresh,
  });

  const setPaused = useMutation({
    mutationFn: (paused: boolean) => inWorkspace((id) => setConfigExportPaused(id, paused)),
    retry: false,
    onError: callerShowsError,
    onSettled: refresh,
  });

  return { ...query, run, setPaused };
}
