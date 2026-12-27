// The git export of the config (Config Volume Plan P7.2): read what the export
// did last, export now, and pause or resume it. Every config version of a
// workspace served from its config volume becomes one commit in the
// workspace's repository. Linking a repository is the repository connection
// (Settings, Git); a pause keeps it. A workspace that keeps its config in git
// answers 409 `config_volume_off` on every call.
//
// The types copy `@kortix/api-contract` (`config-change.ts`); the SDK never
// imports it at runtime, and `src/contract-drift.test.ts` holds them equal.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * What the export did with a workspace. Each version becomes a commit on
 * `branch`: the default branch of a managed repository, `kortix` on the
 * account's own; null with no repository.
 * - `status`: the last run (`ok`, `retrying`, `failed`, `skipped`); null before the export looked at the workspace.
 * - `code`: why it skipped or failed, or `path_skipped` on `ok`; null otherwise.
 * - `up_to_date`: the newest exported version is the head.
 * - `next_attempt_at`: no run before it; null when the next run may start.
 */
export interface ConfigExportState {
  status: 'ok' | 'retrying' | 'failed' | 'skipped' | null;
  code: string | null;
  paused: boolean;
  paused_at: string | null;
  head_version_id: string | null;
  last_version_id: string | null;
  last_commit_sha: string | null;
  up_to_date: boolean;
  next_attempt_at: string | null;
  updated_at: string | null;
  branch: string | null;
}

/** `runConfigExport`: `due` (HTTP 202), the export runs within about 20 s; `up_to_date` (HTTP 200), the head is exported. */
export interface ConfigExportRunResult {
  status: 'due' | 'up_to_date';
}

const exportPath = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/config/export`;

/** What the git export of the config did last, and whether it is paused. */
export async function getConfigExport(workspaceId: string) {
  return unwrap(await backendApi.get<ConfigExportState>(exportPath(workspaceId)));
}

/** Export now. A paused export rejects with 409 `config_export_paused`. */
export async function runConfigExport(workspaceId: string) {
  return unwrap(await backendApi.post<ConfigExportRunResult>(`${exportPath(workspaceId)}/run`, undefined, { showErrors: false }));
}

/** Pause (`true`) or resume (`false`) the git export; a person's setting. Answers the export as `getConfigExport` does. */
export async function setConfigExportPaused(workspaceId: string, paused: boolean) {
  return unwrap(await backendApi.put<ConfigExportState>(exportPath(workspaceId), { paused }, { showErrors: false }));
}
