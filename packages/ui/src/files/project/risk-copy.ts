/**
 * The sentence a change request's row and pane show for its risk rating: why
 * it cannot merge now, else the strongest reason it is not low risk. The
 * server sends codes (apps/api/src/projects/change-request-risk.ts); this maps
 * each to one plain sentence. Null for a low-risk change that can merge.
 */

import type { ReviewItem } from '@kortix/sdk';

/** The `hardcodedUi.reviewRisk` translator, typed loosely: keys are built from codes. */
type RiskTranslator = (key: string, values?: Record<string, string | number>) => string;

const REASON_CODES = new Set([
  'governed_manifest',
  'grant_change',
  'secret_found',
  'scan_incomplete',
  'steers_agent',
  'runs_code',
  'config',
  'special_file',
  'deletes_files',
  'large',
  'unknown_type',
]);

export function riskReasonLine(item: ReviewItem, t: RiskTranslator): string | null {
  if (item.kind !== 'change') return null;
  const blocker = riskBlockerLine(item.detail, t);
  if (blocker) return blocker;
  if (item.risk === 'low' || item.risk === 'none') return null;
  return riskReasonLines(item.detail, t)[0] ?? null;
}

/** Why the change cannot merge now, as one sentence; null when it can. Shown at every risk level. */
export function riskBlockerLine(
  detail: { blocked?: { code: string; count: number } | null },
  t: RiskTranslator,
): string | null {
  if (detail.blocked?.code === 'conflict') return t('blocked.conflict', { count: detail.blocked.count });
  if (detail.blocked?.code === 'nothing_to_merge') return t('blocked.nothing_to_merge');
  return null;
}

/** One sentence per reason the server gave, strongest first. Unknown codes are left out. */
export function riskReasonLines(
  risk: { riskReasons?: RiskReason[]; filesChanged?: number },
  t: RiskTranslator,
): string[] {
  return (risk.riskReasons ?? [])
    .filter((reason) => REASON_CODES.has(reason.code))
    .map((reason) =>
      reason.code === 'large'
        ? t('reason.large', { count: risk.filesChanged ?? 0 })
        : t(`reason.${reason.code}`, { count: reason.count }),
    );
}

export type RiskLevel = 'low' | 'medium' | 'high';

interface RiskReason {
  code: string;
  count: number;
  paths: string[];
}

/** A change request's stored rating, in the shape the risk badge reads. */
export interface ChangeRequestRisk {
  level: RiskLevel;
  riskReasons: RiskReason[];
  filesChanged: number;
  linesChanged: number;
  ready: boolean;
  blocked: { code: string; count: number } | null;
}

const LEVELS = new Set<string>(['low', 'medium', 'high']);

/**
 * The risk rating stored on a change request (`metadata.risk`, written by the
 * server's background rating). Null when the change is not rated, or when the
 * rating is for an older head than the one the change points at now: a stale
 * badge would say "low" about work it never read.
 */
export function changeRequestRisk(cr: {
  metadata?: Record<string, unknown> | null;
  head_commit_sha?: string | null;
}): ChangeRequestRisk | null {
  const raw = cr.metadata?.risk;
  if (!raw || typeof raw !== 'object') return null;
  const risk = raw as Record<string, unknown>;
  if (typeof risk.level !== 'string' || !LEVELS.has(risk.level)) return null;
  if (typeof risk.head_sha === 'string' && cr.head_commit_sha && risk.head_sha !== cr.head_commit_sha) return null;
  const reasons = Array.isArray(risk.reasons) ? (risk.reasons as Record<string, unknown>[]) : [];
  const blocked = risk.blocked && typeof risk.blocked === 'object' ? (risk.blocked as Record<string, unknown>) : null;
  return {
    level: risk.level as RiskLevel,
    riskReasons: reasons.map((reason) => ({
      code: typeof reason.code === 'string' ? reason.code : 'unknown',
      count: typeof reason.count === 'number' ? reason.count : 0,
      paths: Array.isArray(reason.paths) ? (reason.paths as string[]) : [],
    })),
    filesChanged: typeof risk.files_changed === 'number' ? risk.files_changed : 0,
    linesChanged: typeof risk.lines_changed === 'number' ? risk.lines_changed : 0,
    ready: risk.ready === true,
    blocked:
      blocked && typeof blocked.code === 'string'
        ? { code: blocked.code, count: typeof blocked.count === 'number' ? blocked.count : 0 }
        : null,
  };
}

/** Whether a change belongs in the Low risk section: rated low, merges cleanly now, still waiting. */
export function isEasyApply(item: ReviewItem): boolean {
  return (
    item.kind === 'change' &&
    item.status === 'needs_you' &&
    item.risk === 'low' &&
    item.detail.ready === true &&
    !item.detail.blocked
  );
}
