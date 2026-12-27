import { z } from 'zod';

/**
 * GitHub sync (`/workspaces/{workspaceId}/git/sync`): a workspace served from
 * its config volume keeps its repository's default branch, its config and its
 * `/Project` folder in step, both ways. Off until a person turns it on.
 */

/**
 * What the sync does now.
 * - `off`: a person has not turned it on, or turned it off.
 * - `starting`: on, and the first run has not finished.
 * - `in_sync`: both sides hold the same files, apart from `left_out`.
 * - `syncing`: changes are on their way.
 * - `retrying`: the last run failed (`problem`), the next one tries again.
 * - `needs_attention`: a part waits for a person (`problem`, `deletes`).
 */
export const GitSyncStatusSchema = z.enum(['off', 'starting', 'in_sync', 'syncing', 'retrying', 'needs_attention']);
export type GitSyncStatus = z.infer<typeof GitSyncStatusSchema>;

/**
 * Why a run stopped, or left changes out. `code`: `config_invalid` (the
 * manifest in GitHub does not validate, so its config stays out),
 * `access_change` (a push gives an agent rights over who has access, or sends
 * a connector's stored credential to another address: both are done in
 * Kortix), `validator_present`, `push_rejected` (the repository refused the
 * push), `large_delete`, `repository_changed`,
 * `repository_missing`, `branch_missing`, `project_folder_taken`,
 * `storage_full`, `too_many_files`, `repository_unavailable`,
 * `storage_unavailable` or `unexpected`.
 */
export const GitSyncProblemSchema = z.object({ code: z.string(), message: z.string(), paths: z.array(z.string()) });
export type GitSyncProblem = z.infer<typeof GitSyncProblemSchema>;

/**
 * Files one side deleted, more than the sync deletes on the other side on its
 * own: they wait until a person confirms `digest`. `from`: the side they were
 * deleted on. `count` of `total` files.
 */
export const GitSyncDeletesSchema = z.object({
  from: z.enum(['github', 'kortix']),
  count: z.number().int(),
  total: z.number().int(),
  paths: z.array(z.string()),
  digest: z.string(),
});
export type GitSyncDeletes = z.infer<typeof GitSyncDeletesSchema>;

/**
 * A file both sides changed between two runs. `winner`: the copy both sides
 * hold now. `reason`: `newer`, the newer change won; `edit_kept`, one side
 * deleted the file and the other edited it, so the edit stayed; `invalid`,
 * GitHub's copy did not validate. The other copy stays in history, in one
 * place: commit `commit_sha`, or config version `version_id`.
 */
export const GitSyncConflictSchema = z.object({
  path: z.string(),
  winner: z.enum(['github', 'kortix']),
  reason: z.enum(['newer', 'edit_kept', 'invalid']),
  commit_sha: z.string().nullable(),
  version_id: z.string().nullable(),
  created_at: z.string(),
});
export type GitSyncConflict = z.infer<typeof GitSyncConflictSchema>;

/**
 * A file the sync leaves where it is. `reason`: `secret` (it looks like it
 * holds one), `too_large`, `workflow` (a GitHub Actions file changed in
 * Kortix), `config_path` (a file in `/Project` at a path of the config),
 * `no_repo_path`, `symlink`, `submodule`, `path_rejected` (its name does not
 * work on both sides), `path_blocked` (a file or folder with the same name is
 * in the way; it syncs once that is gone), `storage_refused` (Files does not
 * take it as it is) or `collision`.
 */
export const GitSyncLeftOutSchema = z.object({ path: z.string(), reason: z.string() });
export type GitSyncLeftOut = z.infer<typeof GitSyncLeftOutSchema>;

/**
 * `GET /workspaces/{workspaceId}/git/sync`. `commit_sha` and
 * `config_version_id`: the last state both sides held. `can_manage`: the
 * caller, an owner or admin of the account, may turn the sync on and off and
 * confirm deletes; everyone else gets no path (`problem.paths`,
 * `deletes.paths`, `conflicts`, `left_out.files` are empty), since a path may
 * name a file the caller cannot open.
 */
export const GitSyncStateSchema = z.object({
  enabled: z.boolean(),
  status: GitSyncStatusSchema,
  repository: z.string().nullable(),
  branch: z.string().nullable(),
  commit_sha: z.string().nullable(),
  config_version_id: z.string().nullable(),
  enabled_at: z.string().nullable(),
  last_checked_at: z.string().nullable(),
  last_synced_at: z.string().nullable(),
  problem: GitSyncProblemSchema.nullable(),
  deletes: GitSyncDeletesSchema.nullable(),
  conflicts: z.array(GitSyncConflictSchema),
  left_out: z.object({ total: z.number().int(), files: z.array(GitSyncLeftOutSchema) }),
  can_manage: z.boolean(),
});
export type GitSyncState = z.infer<typeof GitSyncStateSchema>;

/** `PUT /workspaces/{workspaceId}/git/sync`: turn the sync on or off. */
export const GitSyncSettingsSchema = z.object({ enabled: z.boolean() });
export type GitSyncSettings = z.infer<typeof GitSyncSettingsSchema>;

/** `POST /workspaces/{workspaceId}/git/sync/run`: `due`, the sync runs at its next tick (every 20 s). */
export const GitSyncRunResultSchema = z.object({ status: z.literal('due') });
export type GitSyncRunResult = z.infer<typeof GitSyncRunResultSchema>;

/** `POST /workspaces/{workspaceId}/git/sync/deletes/confirm`: the `digest` of the deletes that wait. */
export const GitSyncDeletesConfirmSchema = z.object({ digest: z.string().min(1).max(64) });
export type GitSyncDeletesConfirm = z.infer<typeof GitSyncDeletesConfirmSchema>;
