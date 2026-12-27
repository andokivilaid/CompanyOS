/**
 * review-risk — a change request's risk rating, as the Review page shows it
 * (web parity: `RiskSignal` in `packages/ui/src/workspace/review/review-center.tsx`
 * and `risk-copy.ts`).
 *
 * - Signal bars: more and warmer bars, more risk. 1 blue = none, 2 green =
 *   low, 3 orange = medium, 4 red = high. Unfilled bars are neutral.
 * - The reason sentence: why the change cannot merge now, else the strongest
 *   reason it is not low risk. The server sends codes
 *   (`apps/api/src/projects/change-request-risk.ts`); each maps to one key
 *   under `review.risk` in `locales/*.json`.
 *
 * Pure data: unit-tested under `bun test`.
 */
import type { ReviewItem, ReviewItemRisk } from '@kortix/sdk';

export const RISK_BAR_COUNT = 4;

/** Filled bars and their `THEME.accent` tone, per rating. */
export const RISK_SIGNAL: Record<ReviewItemRisk, { bars: number; tone: 'blue' | 'green' | 'orange' | 'red' }> = {
  none: { bars: 1, tone: 'blue' },
  low: { bars: 2, tone: 'green' },
  medium: { bars: 3, tone: 'orange' },
  high: { bars: 4, tone: 'red' },
};

/** The rating's signal, medium for a value this build does not know. */
export function riskSignal(risk: ReviewItemRisk | string | undefined) {
  return RISK_SIGNAL[risk as ReviewItemRisk] ?? RISK_SIGNAL.medium;
}

/** The badge's i18n key: `review.risk.level.<risk>`. */
export function riskLevelKey(risk: ReviewItemRisk | string | undefined): string {
  const level = risk && risk in RISK_SIGNAL ? risk : 'medium';
  return `review.risk.level.${level}`;
}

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

/** An i18n key and its values. */
export interface RiskLine {
  key: string;
  values?: { count: number };
}

/**
 * The reason sentence for a change, or null: a low-risk change that can merge
 * has none, and neither does a change the server has not rated yet.
 */
export function riskReasonLine(item: ReviewItem): RiskLine | null {
  if (item.kind !== 'change') return null;
  const detail = item.detail;
  if (detail.blocked?.code === 'conflict') {
    // A count of 0 (or none) names no number: "Edits the same files as a newer change".
    const count = detail.blocked.count;
    return count > 0
      ? { key: 'review.risk.blocked.conflict', values: { count } }
      : { key: 'review.risk.blocked.conflictNoCount' };
  }
  if (detail.blocked?.code === 'nothing_to_merge') return { key: 'review.risk.blocked.nothing_to_merge' };
  if (item.risk === 'low' || item.risk === 'none') return null;
  const top = detail.riskReasons?.find((reason) => REASON_CODES.has(reason.code));
  if (!top) return null;
  if (top.code === 'large') return { key: 'review.risk.reason.large', values: { count: detail.filesChanged ?? 0 } };
  return { key: `review.risk.reason.${top.code}`, values: { count: top.count } };
}
