/**
 * The words of an approval's outcome row (`components/session/turn/approval-notice.tsx`):
 * web's English locale, `approvalNotice` in `apps/web/translations/en.json`.
 */
import type { ApprovalNotice, ApprovalNoticeReason, ApprovalNoticeState } from '@kortix/shared';

export const APPROVAL_STATE: Record<ApprovalNoticeState, string> = {
  approved: 'Approved, not run yet',
  denied: 'Denied',
  succeeded: 'Succeeded',
  failed: 'Failed',
  unknown: 'May have run',
  not_run: "Approved, but didn't run",
};

export const APPROVAL_REASON: Record<ApprovalNoticeReason, string> = {
  permission: "The connected account doesn't have permission to do this.",
  sign_in: "The app didn't accept the connected account's sign-in.",
  rate_limited: 'The app is limiting how often it can be used. Try again later.',
  timeout: "The app didn't answer in time. Check it before you run this again.",
  unavailable: "The app isn't available right now. Try again later.",
  app_error: 'The app returned an error.',
  content_changed: 'The content changed after the approval, so it needs a new one.',
  expired: 'The approval ran out before the action started.',
};

export const APPROVAL_CHECK_FIRST = 'Kortix lost track of this action. Check the app before you run it again.';

/** The line under the state, in plain words; null when the state says it all. */
export function approvalWhy(notice: ApprovalNotice): string | null {
  if (notice.reason) return APPROVAL_REASON[notice.reason];
  return notice.state === 'unknown' ? APPROVAL_CHECK_FIRST : notice.message;
}
