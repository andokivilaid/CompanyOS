// Review policy — what Kortix does on its own with proposed changes (change
// requests) that wait for review: reminders and the dismissal of changes that
// waited too long. Stored per workspace.
// Everything here acts only while the workspace's `review_automation` feature
// flag is on.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

export interface ReviewPolicy {
  /** Tell people about changes that wait (`review_waiting` notifications). */
  reminders: boolean;
  /** Dismiss an open change after this many days without activity; null never dismisses. */
  stale_dismiss_days: number | null;
}

/** The settings a person may change. Each key is optional; the server keeps the others. */
export interface ReviewPolicyPatch {
  reminders?: boolean;
  stale_dismiss_days?: number | null;
}

/** The workspace's review policy. Needs `project.gitops.read`. */
export async function getReviewPolicy(projectId: string): Promise<ReviewPolicy> {
  const res = unwrap(await backendApi.get<{ review_policy: ReviewPolicy }>(`/workspaces/${projectId}/review-policy`));
  return res.review_policy;
}

/**
 * Change the workspace's review policy. A person only: a browser session or an
 * unscoped personal token, with `project.gitops.merge`. An agent session, a
 * service account, a project-bound token or a third-party OAuth app gets 403.
 * 400 `REVIEW_POLICY_INVALID` names the key it refused.
 */
export async function updateReviewPolicy(projectId: string, patch: ReviewPolicyPatch): Promise<ReviewPolicy> {
  const res = unwrap(
    await backendApi.patch<{ review_policy: ReviewPolicy }>(`/workspaces/${projectId}/review-policy`, patch, { showErrors: false }),
  );
  return res.review_policy;
}
