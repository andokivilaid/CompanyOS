/** A pass that stopped: a class and a message for the status, never a remote's text or file content. */
export class RepoSyncError extends Error {
  constructor(
    readonly code: RepoSyncErrorCode,
    message: string,
    readonly paths: readonly string[] = [],
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'RepoSyncError';
  }
}

/** Why a pass stopped, or left a part of the changes out. */
export type RepoSyncErrorCode =
  // Waits for a person.
  | 'config_invalid'
  | 'access_change'
  | 'validator_present'
  | 'push_rejected'
  | 'large_delete'
  | 'repository_changed'
  | 'repository_missing'
  | 'branch_missing'
  | 'project_folder_taken'
  | 'storage_full'
  | 'too_many_files'
  // Tried again on its own.
  | 'repository_unavailable'
  | 'storage_unavailable'
  | 'unexpected';

/** The codes a person has to act on; every other one is retried with a growing wait. */
export const NEEDS_PERSON: ReadonlySet<string> = new Set<RepoSyncErrorCode>([
  'config_invalid',
  'access_change',
  'validator_present',
  'push_rejected',
  'large_delete',
  'repository_changed',
  'repository_missing',
  'branch_missing',
  'project_folder_taken',
  'storage_full',
  'too_many_files',
]);

/** The branch moved while the pass worked: the next tick starts over from the new commit. No failure. */
export class SyncAgainError extends Error {
  constructor() {
    super('The branch moved during the sync');
    this.name = 'SyncAgainError';
  }
}
