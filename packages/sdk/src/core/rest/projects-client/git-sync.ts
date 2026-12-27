// GitHub sync: a workspace served from its config volume keeps its
// repository's default branch, its config and its `/Project` folder in step,
// both ways. Off until an owner or admin turns it on. A workspace that keeps
// its config in git answers 409 `config_volume_off` on every call.
//
// The types copy `@kortix/api-contract` (`git-sync.ts`); the SDK never imports
// it at runtime, and `src/contract-drift.test.ts` holds them equal.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** A file both sides changed. `winner`: the copy both sides hold now; the other one is in `commit_sha`, or in config version `version_id`. */
export interface GitSyncConflict {
  path: string;
  winner: 'github' | 'kortix';
  /** `newer`: the newer change won. `edit_kept`: one side deleted the file, the other edited it. `invalid`: GitHub's copy did not validate. */
  reason: 'newer' | 'edit_kept' | 'invalid';
  commit_sha: string | null;
  version_id: string | null;
  created_at: string;
}

/**
 * What GitHub sync does now.
 * - `status`: `off`, `starting` (the first run has not finished), `in_sync`, `syncing`, `retrying`, or `needs_attention` (a part waits for a person).
 * - `commit_sha`, `config_version_id`: the last state both sides held.
 * - `problem`: why the last run stopped or left changes out (`code`, for example `config_invalid`, `access_change`, `push_rejected`, `large_delete`).
 * - `deletes`: a large delete that waits for `confirmGitSyncDeletes` with its `digest`. `from`: the side the files were deleted on.
 * - `left_out`: files the sync leaves where they are, each with a `reason` (`secret`, `too_large`, `workflow`, `config_path`, ...).
 * - `can_manage`: the caller, an owner or admin of the account, may change the sync. Anyone else gets no path.
 */
export interface GitSyncState {
  enabled: boolean;
  status: 'off' | 'starting' | 'in_sync' | 'syncing' | 'retrying' | 'needs_attention';
  repository: string | null;
  branch: string | null;
  commit_sha: string | null;
  config_version_id: string | null;
  enabled_at: string | null;
  last_checked_at: string | null;
  last_synced_at: string | null;
  problem: { code: string; message: string; paths: string[] } | null;
  deletes: { from: 'github' | 'kortix'; count: number; total: number; paths: string[]; digest: string } | null;
  conflicts: GitSyncConflict[];
  left_out: { total: number; files: Array<{ path: string; reason: string }> };
  can_manage: boolean;
}

/** `runGitSync`: the sync runs within about 20 s. */
export interface GitSyncRunResult {
  status: 'due';
}

const syncPath = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/git/sync`;

/** GitHub sync of a workspace: whether it is on, what it did last, and what waits. */
export async function getGitSync(workspaceId: string) {
  return unwrap(await backendApi.get<GitSyncState>(syncPath(workspaceId)));
}

/**
 * Turn GitHub sync on or off; an owner's or admin's setting. While it is on,
 * anyone who can push to the repository can change agents, prompts and
 * permissions in the workspace. 409 `git_sync_no_repository` without a repository.
 */
export async function setGitSyncEnabled(workspaceId: string, enabled: boolean) {
  return unwrap(await backendApi.put<GitSyncState>(syncPath(workspaceId), { enabled }, { showErrors: false }));
}

/** Sync now. Rejects with 409 `git_sync_off` while the sync is off. */
export async function runGitSync(workspaceId: string) {
  return unwrap(await backendApi.post<GitSyncRunResult>(`${syncPath(workspaceId)}/run`, undefined, { showErrors: false }));
}

/** Let the large delete of `GitSyncState.deletes` through, by its `digest`. Rejects with 409 `git_sync_deletes_changed` when another one waits now. */
export async function confirmGitSyncDeletes(workspaceId: string, digest: string) {
  return unwrap(await backendApi.post<GitSyncState>(`${syncPath(workspaceId)}/deletes/confirm`, { digest }, { showErrors: false }));
}
