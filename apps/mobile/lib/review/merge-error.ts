/**
 * merge-error — one plain sentence for each way a merge can fail, and whether
 * anything changed. Replaces the server's raw message and the old generic
 * "The review action failed" toast.
 *
 * The merge route answers every refusal with `{ error, code, ... }` (the C1
 * contract of the review system build): `MERGE_CONFLICT` adds `conflicts`,
 * `CR_NOT_OPEN` adds `status`, and `CR_ALREADY_MERGED` says another merge won. A refusal means nothing was merged. A failure
 * with no code (network, timeout) leaves the outcome unknown, and the
 * sentence says so.
 *
 * Pure data: unit-tested under `bun test`. Each key is under `review.` in
 * `locales/*.json`.
 */
import type { RiskLine } from './review-risk';

interface ErrorLike {
  status?: number;
  code?: string;
  details?: { conflicts?: unknown; status?: unknown } | null;
}

const BY_CODE: Record<string, string> = {
  CR_HEAD_MOVED: 'review.mergeError.headMoved',
  CR_NOTHING_TO_MERGE: 'review.mergeError.nothingToMerge',
  CR_HEAD_GONE: 'review.mergeError.headGone',
  CR_SECRET_DETECTED: 'review.mergeError.secret',
  MANIFEST_INVALID: 'review.mergeError.manifestInvalid',
  CR_GOVERNANCE_UNVERIFIED: 'review.mergeError.governanceUnverified',
  CR_SELF_MERGE_REFUSED: 'review.mergeError.selfMerge',
  repository_disconnected: 'review.mergeError.repoDisconnected',
  repository_push_rejected: 'review.mergeError.pushRejected',
  git_mirror_unavailable: 'review.mergeError.gitUnavailable',
  CR_MERGE_FAILED: 'review.mergeError.failed',
  CR_RISK_NOT_LOW: 'review.mergeError.riskNotLow',
  CR_ALREADY_MERGED: 'review.mergeError.alreadyMerged',
  CR_HEAD_NOT_PUSHED: 'review.mergeError.headMoved',
  // The merge still runs on the server: it can land.
  CR_HELD_MERGE_BUSY: 'review.mergeError.unknown',
};

/** The sentence a failed merge toasts, as an i18n key and its values. */
export function mergeErrorLine(error: unknown): RiskLine {
  const failure = (error && typeof error === 'object' ? error : {}) as ErrorLike;
  const code = typeof failure.code === 'string' ? failure.code : undefined;
  if (code === 'MERGE_CONFLICT') {
    const conflicts = failure.details?.conflicts;
    const count = Array.isArray(conflicts) ? conflicts.length : 0;
    return count > 0
      ? { key: 'review.mergeError.conflict', values: { count } }
      : { key: 'review.mergeError.conflictNoCount' };
  }
  if (code === 'CR_NOT_OPEN') {
    const status = failure.details?.status;
    if (status === 'merged') return { key: 'review.mergeError.alreadyMerged' };
    if (status === 'closed') return { key: 'review.mergeError.alreadyDismissed' };
    return { key: 'review.mergeError.notOpen' };
  }
  if (code && BY_CODE[code]) return { key: BY_CODE[code] };
  if (failure.status === 403) return { key: 'review.mergeError.forbidden' };
  // Any other answer from the server is still a refusal: nothing merged.
  if (typeof failure.status === 'number' && failure.status >= 400 && failure.status < 500) {
    return { key: 'review.mergeError.failed' };
  }
  return { key: 'review.mergeError.unknown' };
}

/**
 * The toast of any failed verdict. A merge gets its sentence above. Another
 * call (close, request changes, an approval) shows the server's message, or
 * says nothing changed when there is none.
 */
export function reviewVerdictErrorText(
  t: (key: string, values?: Record<string, unknown>) => string,
  error: unknown,
  call: string | undefined,
): string {
  if (call === 'merge') {
    const line = mergeErrorLine(error);
    return t(line.key, line.values);
  }
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim() ? message : t('review.actionFailed');
}
