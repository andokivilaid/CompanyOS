/**
 * Projects data client — backed by @kortix/sdk.
 *
 * Every function below is `@kortix/sdk`'s, re-exported or adapted to the
 * argument shape mobile's callers use. No call here builds its own request.
 */

import * as sdk from '@kortix/sdk';

// ── Accounts ─────────────────────────────────────────────────────────────────

export type { ProjectRole, ConnectorSharing, KortixAccount } from '@kortix/sdk';
export { listAccounts } from '@kortix/sdk';

// ── Workspaces ───────────────────────────────────────────────────────────────

export type { Workspace } from '@kortix/sdk';
export { listWorkspaces } from '@kortix/sdk';

// ── Projects ─────────────────────────────────────────────────────────────────

export type { KortixProject, ProjectInput } from '@kortix/sdk';

export {
  listProjectsForAccount,
  getProject,
  inviteRepoCollaborator,
  isManagedGithubProject,
  archiveProject,
  updateProject,
} from '@kortix/sdk';

// ── Project sessions ─────────────────────────────────────────────────────────

export type { ProjectSession } from '@kortix/sdk';
/** The SDK's `createProjectSession` takes this as an inline (unnamed) type;
 *  derive the name mobile used to export rather than duplicating the shape. */
export type CreateProjectSessionInput = NonNullable<Parameters<typeof sdk.createProjectSession>[1]>;
/** Mobile's own name for the SDK's `ConnectorSharing` reused on sessions. */
export type { ConnectorSharing as SessionSharing } from '@kortix/sdk';

export {
  listProjectSessions,
  listProjectSessionsPage,
  getProjectSession,
  createProjectSession,
  recoverProjectSession,
  restartProjectSession,
  updateProjectSession,
  deleteProjectSession,
  setProjectSessionSharing,
  setSessionArchived,
  setSessionPinned,
  stopProjectSession,
} from '@kortix/sdk';
/** The viewer's own pin and archive of a session (KRTX-2418). */
export type { SessionListState } from '@kortix/sdk';

// ── Session participants and message authors ─────────────────────────────────

export type { SessionMessageAuthor, SessionMessageAuthors, SessionParticipant, SessionParticipants } from '@kortix/sdk';
export { getSessionMessageAuthors, getSessionParticipants } from '@kortix/sdk';

export type { SessionStartResult } from '@kortix/sdk';

/**
 * THE session-open call. Mobile's session-open loop needs the error, so it uses
 * `startProjectSessionOrThrow`, not `startProjectSession` (which yields `null`
 * on a transient failure):
 * - a 402 opens the upgrade sheet (`getUpgradeGate`, ProjectScreen);
 * - any other failure goes to `connectStepFromRequestError`
 *   (lib/session/connect-step.ts), which shows ONE error.
 */
export { startProjectSessionOrThrow as startProjectSession } from '@kortix/sdk';

// ── Project config detail (agents / skills / commands) ───────────────────────

export type { ProjectConfigSummary, ProjectLlmCatalogResponse } from '@kortix/sdk';
export type ProjectAgentEntry = sdk.ProjectConfigSummary['agents'][number];

export {
  getModelDefaults,
  getProjectDetail,
  getProjectModelPicker,
} from '@kortix/sdk';

// ── Connectors ───────────────────────────────────────────────────────────────

export {
  listConnectors,
  // The hosted connect flow and its confirmation. The redirect URIs send the
  // in-app browser back to the app (components/session/ConnectorAuthSheet.tsx).
  connectorConnect,
  connectorFinalize,
} from '@kortix/sdk';

// ── Project access (members) ─────────────────────────────────────────────────

export type { ProjectAccessMember } from '@kortix/sdk';

export {
  listProjectAccess,
  updateProjectAccess,
  revokeProjectAccess,
} from '@kortix/sdk';

// ── Pending project invites ──────────────────────────────────────────────────

export type { PendingProjectInvite } from '@kortix/sdk';

export {
  listPendingProjectInvites,
  revokePendingProjectInvite,
  resendPendingProjectInvite,
} from '@kortix/sdk';

// ── Project secrets ──────────────────────────────────────────────────────────

export type { ProjectSecret } from '@kortix/sdk';

/** Keeps the old defensive bare-array fallback on top of the SDK's version
 *  (belt-and-braces against a legacy response shape; harmless if never hit). */
export async function listProjectSecrets(projectId: string): Promise<sdk.ProjectSecretsResponse> {
  const res = await sdk.listProjectSecrets(projectId);
  if (Array.isArray(res)) return { items: res as unknown as sdk.ProjectSecret[], required: [], optional: [] };
  return { ...res, items: res.items ?? [] };
}

export {
  upsertProjectSecret,
  deleteProjectSecret,
  setPersonalProjectSecret,
  deletePersonalProjectSecret,
} from '@kortix/sdk';

// ── Triggers — schedules (cron) + webhooks ───────────────────────────────────

export type {
  ProjectTrigger,
  CreateProjectTriggerInput,
  UpdateProjectTriggerInput,
} from '@kortix/sdk';

export {
  listProjectTriggers,
  createProjectTrigger,
  updateProjectTrigger,
  deleteProjectTrigger,
  fireProjectTrigger,
} from '@kortix/sdk';

// ── Change requests ──────────────────────────────────────────────────────────

export type {
  ChangeRequest,
  ProjectCommitFile,
  ProjectBranch,
} from '@kortix/sdk';
/** The SDK's `openChangeRequest` takes this as an inline (unnamed) type;
 *  derive the name mobile used to export rather than duplicating the shape. */
export type OpenChangeRequestInput = Parameters<typeof sdk.openChangeRequest>[1];
/** Mobile's name for the SDK's `ChangeRequestDiffResponse`. */
export type { ChangeRequestDiffResponse as ChangeRequestDiff } from '@kortix/sdk';

export {
  listChangeRequests,
  getChangeRequestMergePreview,
  openChangeRequest,
  closeChangeRequest,
  reopenChangeRequest,
  revertChangeRequest,
  listProjectBranches,
} from '@kortix/sdk';

/**
 * Merge a change request; for a held change, accept it. `expectedRevision`:
 * the revision paired with the diff the person reviewed (`reviewedRevision`).
 * With no message and no revision (a git change request; `path_access` off)
 * the body is `{}`, as before.
 */
export function mergeChangeRequest(
  projectId: string,
  crId: string,
  options: { message?: string; expectedRevision?: number } = {},
) {
  const input = {
    ...(options.message ? { message: options.message } : {}),
    ...(options.expectedRevision !== undefined ? { expected_revision: options.expectedRevision } : {}),
  };
  return sdk.mergeChangeRequest(projectId, crId, Object.keys(input).length > 0 ? input : undefined);
}

/** Mobile calls this with positional `(from, into)`; the SDK's `getVersionDiff`
 *  (it lives in `change-requests.ts`, not `git-history.ts`) takes `{ from, into }`. */
export function getVersionDiff(projectId: string, from: string, into: string) {
  return sdk.getVersionDiff(projectId, { from, into });
}

// ── Project files ────────────────────────────────────────────────────────────

export type { ProjectCommit } from '@kortix/sdk';
export { listProjectDirectory, searchProjectFiles, getProjectFileHistory, readProjectFile } from '@kortix/sdk';

/** Mobile calls this with a positional `path?: string`; the SDK's
 *  `getProjectCommitDiff` (in `git-history.ts`) takes `options?: { path? }`. */
export function getProjectCommitDiff(projectId: string, sha: string, path?: string) {
  return sdk.getProjectCommitDiff(projectId, sha, path ? { path } : undefined);
}

/** The archive and one file's raw bytes as `{ url, headers }`, for expo-file-system to stream to disk. */
export { projectArchiveRequest, workspaceFileRawRequest } from '@kortix/sdk';
