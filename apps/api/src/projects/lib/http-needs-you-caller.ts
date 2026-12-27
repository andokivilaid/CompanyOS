/**
 * The Needs you caller of one HTTP request: who asks, which sessions they see,
 * and which stores they may decide in. Built here, from the request, for the
 * Needs you route and for the Bot list's per-Bot counts (`needsYouByBot`), so
 * both answer the same items.
 */
import type { Context } from 'hono';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../iam';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import type { AppEnv } from '../../types';
import { loadProjectForUser, projectCapabilityAllowed } from './access';
import type { ApprovalCaller } from './approval-authority';
import { approvalCallerOf } from './http-approval-caller';
import { grantDeciderOf } from './http-grant-decider';
import type { NeedsYouCaller } from './needs-you/stores';
import { reviewReadView } from '../review-work-access';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

export async function needsYouCallerOf(c: Context<AppEnv>, loaded: LoadedProject): Promise<NeedsYouCaller> {
  const { row, userId } = loaded;
  const projectId = row.projectId;
  const boundSessionId = callerKortixSessionId(c);
  let approvalCaller: Promise<ApprovalCaller> | null = null;
  const [reviewRead, reviewAct, mayManageMembers] = await Promise.all([
    projectCapabilityAllowed(c, userId, row.accountId, projectId, PROJECT_ACTIONS.PROJECT_REVIEW_READ),
    projectCapabilityAllowed(c, userId, row.accountId, projectId, PROJECT_ACTIONS.PROJECT_REVIEW_ACT),
    projectCapabilityAllowed(c, userId, row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE),
  ]);
  const reviewView = reviewRead ? await reviewReadView(c, loaded) : null;
  const goalUserId = resolveFeatureFlag(row.metadata, 'goals') && !isProjectSessionPrincipal(c) ? userId : null;
  return {
    projectId,
    userId,
    loaded,
    visibility: { callerSessionId: (c.get('sessionId') as string | undefined) ?? null, boundCredentialSessionId: boundSessionId },
    boundSessionId,
    approvalCaller: () => (approvalCaller ??= approvalCallerOf(c, loaded, projectId)),
    reviewView,
    reviewAct,
    mayManageMembers,
    goalUserId,
    mayDecideGrant: grantDeciderOf(c, loaded, projectId),
  };
}
