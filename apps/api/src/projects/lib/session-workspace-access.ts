import { PROJECT_ACTIONS } from '../../iam/actions';
import {
  repositoryAccessFromSessionMetadata,
} from './session-sandbox-metadata';
import { sessionRepositoryAccessNow, sessionRepositoryVerdictNow, type SessionRepositoryGateInput, type SessionRepositoryVerdict } from './session-repository-access';

const REPOSITORY_ACTIONS = new Set<string>([
  PROJECT_ACTIONS.PROJECT_FILE_READ,
  PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  PROJECT_ACTIONS.PROJECT_GITOPS_READ,
  PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
  PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
]);

export function isRepositoryProjectAction(action: string): boolean {
  return REPOSITORY_ACTIONS.has(action);
}

export function workspaceMetadataAllowsRepositoryAccess(metadata: unknown): boolean {
  return repositoryAccessFromSessionMetadata(metadata);
}

/**
 * May this session use the repository? A stored `false` is decided again from
 * the current kortix.yaml before it refuses, and a stored `true` against view
 * mode, from `input.project` when the caller read it
 * (session-repository-access.ts).
 */
export async function sessionWorkspaceAllowsRepositoryAccess(input: SessionRepositoryGateInput): Promise<boolean> {
  return sessionRepositoryAccessNow(input);
}

/** {@link sessionWorkspaceAllowsRepositoryAccess} with the reason of its answer: a refusal in view mode names M1. */
export async function sessionWorkspaceRepositoryVerdict(input: SessionRepositoryGateInput): Promise<SessionRepositoryVerdict> {
  return sessionRepositoryVerdictNow(input);
}

/**
 * What a session that is refused repository access reads: why, and how a
 * running session gets it. Git prints it on a refused push; the API and the
 * CLI carry it with the code `session_repository_access_denied`.
 */
export const SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE = 'session workspace does not allow repository access';
export const SESSION_REPOSITORY_ACCESS_DENIED_HINT =
  "the session's agent has no project.gitops.read in kortix_permissions, or the person who started the session " +
  'cannot read the workspace files. Merge the grant to the default branch: the session uses it from its next ' +
  'push or `kortix cr`, with no new session.';

/**
 * Why a session in view mode has no repository access (owner decision M1,
 * Drive-style Access Plan A4.5): git is admin-only, and no grant changes it.
 * The refusal's code stays `session_repository_access_denied`.
 */
export const SESSION_REPOSITORY_ACCESS_VIEW_HINT =
  'git is admin-only while Drive-style access is on: workspace owners and admins clone and push the workspace ' +
  'repository, and a session never does (git_needs_manage). Read and change files with `kortix config pull` and ' +
  '`kortix config push`, or in Files.';

/** The hint of a refused session: {@link SESSION_REPOSITORY_ACCESS_VIEW_HINT} when view mode decided it, else today's. */
export function sessionRepositoryAccessHint(byView: boolean): string {
  return byView ? SESSION_REPOSITORY_ACCESS_VIEW_HINT : SESSION_REPOSITORY_ACCESS_DENIED_HINT;
}
