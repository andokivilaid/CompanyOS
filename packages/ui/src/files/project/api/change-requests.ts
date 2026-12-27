/**
 * Change-request data fetchers for the project-files feature. Thin wrappers
 * over `@kortix/sdk` so the feature module's hooks can keep their
 * query keys colocated with the rest of the file-explorer caches.
 */

import { retryWhileGitIsBusy } from '../merge-retry';
import {
  closeChangeRequest,
  getChangeRequest,
  getChangeRequestDiffWithRevision,
  getChangeRequestMergePreview,
  getVersionDiff,
  listChangeRequests,
  mergeChangeRequest,
  openChangeRequest,
  reopenChangeRequest,
  requestChangesOnChangeRequest,
  revertChangeRequest,
  type ChangeRequest,
  type ListChangeRequestsOptions,
  type ChangeRequestDetailResponse,
  type ChangeRequestDiffResponse,
  type ChangeRequestDiffWithRevision,
  type ChangeRequestMergePreview,
  type ChangeRequestMergeResponse,
  type ChangeRequestRevertResponse,
  type ChangeRequestStatus,
  type CommitSessionResult,
  type VersionDiffPreview,
} from '@kortix/sdk';

export type {
  ChangeRequest,
  ChangeRequestDetailResponse,
  ChangeRequestDiffResponse,
  ChangeRequestDiffWithRevision,
  ChangeRequestMergePreview,
  ChangeRequestMergeResponse,
  ChangeRequestRevertResponse,
  ChangeRequestStatus,
  CommitSessionResult,
  VersionDiffPreview,
};

/** One page of change requests (default 50); `next_cursor` continues it. */
export async function fetchChangeRequests(
  projectId: string,
  status?: ChangeRequestStatus | 'all',
  options?: ListChangeRequestsOptions,
) {
  return listChangeRequests(projectId, status, options);
}

export async function fetchChangeRequest(projectId: string, crId: string) {
  return getChangeRequest(projectId, crId);
}

/**
 * The diff and the revision an accept names. The SDK reads the change request
 * before the diff, so the revision is never newer than the diff; a git
 * `headRef` (no `held:` prefix) has no revision and reads the diff alone.
 */
export async function fetchChangeRequestDiffWithRevision(projectId: string, crId: string, headRef?: string) {
  return getChangeRequestDiffWithRevision(projectId, crId, headRef ? { head_ref: headRef } : undefined);
}

export async function fetchChangeRequestMergePreview(projectId: string, crId: string) {
  return getChangeRequestMergePreview(projectId, crId);
}

export async function createChangeRequest(
  projectId: string,
  input: {
    title: string;
    description?: string;
    head_ref: string;
    base_ref?: string;
    session_id?: string;
  },
) {
  return openChangeRequest(projectId, input);
}

/**
 * Merge `crId`. `expectedRevision`: the revision paired with the diff the
 * reviewer saw (`ChangeRequestDiffWithRevision.revision`). Without one (a git
 * change request; a held change with `path_access` off) the body is `{}`, as
 * before. `options.max_risk: 'low'` asks the server to refuse the merge when
 * the change's risk is not low (Merge all in the Low risk section).
 */
export async function performMerge(
  projectId: string,
  crId: string,
  expectedRevision?: number,
  options?: { max_risk?: 'low' },
) {
  const body = {
    ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
    ...(options?.max_risk ? { max_risk: options.max_risk } : {}),
  };
  return retryWhileGitIsBusy(() => mergeChangeRequest(projectId, crId, Object.keys(body).length ? body : undefined));
}

export async function performClose(projectId: string, crId: string) {
  return closeChangeRequest(projectId, crId);
}

/** Undo a merged request with one new commit on its base branch. */
export async function performRevert(projectId: string, crId: string) {
  return revertChangeRequest(projectId, crId);
}

export async function performReopen(projectId: string, crId: string) {
  return reopenChangeRequest(projectId, crId);
}

export async function performRequestChanges(projectId: string, crId: string, feedback: string) {
  return requestChangesOnChangeRequest(projectId, crId, feedback);
}

export async function fetchVersionDiff(projectId: string, input: { from: string; into: string }) {
  return getVersionDiff(projectId, input);
}
