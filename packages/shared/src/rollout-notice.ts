/**
 * The CI rollout notice: the `critical` banner `scripts/ci-rollout-notice.ts`
 * raises at the start of a Deploy Prod roll and lowers when the run ends. The
 * title marks it as CI's own, apart from a manual incident banner.
 */
export const ROLLOUT_NOTICE_TITLE = 'Release in progress';

/**
 * How long a rollout notice may show after the API stamped its `updatedAt`.
 * Deploy Prod's job budgets from the raise to the lower sum to 139 min
 * (deploy-ecs 62 + verify-live-version 20 + deploy-web-vercel 30 +
 * frontend-auth-proof 12 + maintenance-banner-off 15); 3 h leaves room for
 * runner queueing. A notice older than this outlived a failed lower step.
 */
export const ROLLOUT_NOTICE_MAX_AGE_MS = 3 * 60 * 60 * 1000;

interface Notice {
  level?: string;
  title?: string;
  updatedAt?: string;
}

export function isRolloutNotice(config: Notice): boolean {
  return config.level === 'critical' && config.title === ROLLOUT_NOTICE_TITLE;
}

/**
 * True for a rollout notice past its lifetime: readers serve normal operation
 * instead, so a stale notice clears without a cleanup write or another deploy.
 * A manual incident never expires, and an unparseable age keeps the notice.
 */
export function isStaleRolloutNotice(config: Notice): boolean {
  return (
    isRolloutNotice(config) &&
    Date.now() - Date.parse(config.updatedAt ?? '') > ROLLOUT_NOTICE_MAX_AGE_MS
  );
}
