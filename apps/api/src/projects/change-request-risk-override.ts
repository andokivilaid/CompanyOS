/**
 * A person's risk override on a change request (review v2 C9).
 *
 * Stored in `change_requests.metadata.risk_override = { level, by, by_name, at,
 * note, head_sha }`. It holds only for the head it was set on: a new push makes
 * it stale and the computed rating shows again.
 *
 * - Raising (or keeping) the level is always allowed.
 * - Lowering is allowed only when the computed rating for the current head
 *   exists, carries no high reason (secret, grant, governed manifest, scan
 *   incomplete), and every changed file is content (the risk engine's low
 *   allow-list; a deletion or a large change of content files counts as
 *   content). Else 409 `CR_RISK_OVERRIDE_REFUSED` with the reason.
 */
import { changeRequests } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { storedRiskOf, type ChangeRiskLevel, type ChangeRiskReasonCode } from './change-request-risk';

export const CR_RISK_OVERRIDE_REFUSED = 'CR_RISK_OVERRIDE_REFUSED';
export const RISK_OVERRIDE_NOTE_MAX = 500;

const RANK: Record<ChangeRiskLevel, number> = { low: 0, medium: 1, high: 2 };

/** Reasons a change keeps when it is still content only. */
const CONTENT_REASONS: ReadonlySet<ChangeRiskReasonCode> = new Set(['deletes_files', 'large']);
const HIGH_REASONS: ReadonlySet<ChangeRiskReasonCode> = new Set([
  'governed_manifest',
  'grant_change',
  'secret_found',
  'scan_incomplete',
]);

export interface StoredRiskOverride {
  level: ChangeRiskLevel;
  by: string;
  by_name: string | null;
  at: string;
  note: string | null;
  head_sha: string;
}

export type RiskOverrideRefusal = 'not_rated' | 'high_reason' | 'not_content';

export type RiskOverrideDecision =
  | { ok: true; level: ChangeRiskLevel; direction: 'raise' | 'same' | 'lower' }
  | { ok: false; reason: RiskOverrideRefusal; codes: ChangeRiskReasonCode[]; error: string };

export type RiskOverrideInput = { ok: true; level: ChangeRiskLevel; note: string | null } | { ok: false; error: string };

/** Validate `{ level, note? }`. Pure. */
export function parseRiskOverrideInput(body: Record<string, unknown>): RiskOverrideInput {
  const level = body.level;
  if (level !== 'low' && level !== 'medium' && level !== 'high') {
    return { ok: false, error: '`level` must be "low", "medium" or "high".' };
  }
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
    return { ok: false, error: '`note` must be a string.' };
  }
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > RISK_OVERRIDE_NOTE_MAX) {
    return { ok: false, error: `\`note\` has ${note.length} characters; the limit is ${RISK_OVERRIDE_NOTE_MAX}.` };
  }
  return { ok: true, level, note: note || null };
}

/**
 * May a person set `target` on a change whose metadata and head are these?
 * Compares with the computed rating (an unrated change reads as medium). Pure.
 */
export function decideRiskOverride(metadata: unknown, headSha: string | null, target: ChangeRiskLevel): RiskOverrideDecision {
  const stored = headSha ? storedRiskOf(metadata, headSha) : null;
  const computed: ChangeRiskLevel = stored?.level ?? 'medium';
  if (RANK[target] >= RANK[computed]) {
    return { ok: true, level: target, direction: RANK[target] > RANK[computed] ? 'raise' : 'same' };
  }
  if (!stored) {
    return {
      ok: false,
      reason: 'not_rated',
      codes: [],
      error: 'Kortix has not rated the latest version of this change yet, so its risk cannot be lowered. Try again in a minute.',
    };
  }
  const codes = stored.reasons.map((reason) => reason.code);
  const high = codes.filter((code) => HIGH_REASONS.has(code));
  if (high.length > 0) {
    return {
      ok: false,
      reason: 'high_reason',
      codes: high,
      error: 'This change adds a secret, changes what agents may do, changes kortix.yaml or could not be checked in full. Its risk cannot be lowered.',
    };
  }
  const notContent = codes.filter((code) => !CONTENT_REASONS.has(code));
  if (notContent.length > 0) {
    return {
      ok: false,
      reason: 'not_content',
      codes: notContent,
      error: 'Only a change to documents, tables and images can be lowered. This one changes files that run, configure or steer an agent.',
    };
  }
  return { ok: true, level: target, direction: 'lower' };
}

const LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high']);

/** The stored override when it still names this head, else null. Pure. */
export function validRiskOverride(metadata: unknown, headSha: string | null): StoredRiskOverride | null {
  const raw = (metadata as { risk_override?: unknown } | null)?.risk_override;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.level !== 'string' || !LEVELS.has(o.level)) return null;
  if (typeof o.head_sha !== 'string' || !headSha || o.head_sha !== headSha) return null;
  if (typeof o.by !== 'string' || typeof o.at !== 'string') return null;
  return {
    level: o.level as ChangeRiskLevel,
    by: o.by,
    by_name: typeof o.by_name === 'string' && o.by_name ? o.by_name : null,
    at: o.at,
    note: typeof o.note === 'string' && o.note ? o.note : null,
    head_sha: o.head_sha,
  };
}

/**
 * Store the override on an OPEN change whose head is still `headSha`, in one
 * statement. Returns the row, or null when the row is gone, closed or the head
 * moved since the read (the caller answers 409).
 */
export async function writeRiskOverride(crId: string, projectId: string, override: StoredRiskOverride) {
  const [row] = await db
    .update(changeRequests)
    .set({
      metadata: sql`(case when jsonb_typeof(${changeRequests.metadata}) = 'object' then ${changeRequests.metadata} else '{}'::jsonb end) || jsonb_build_object('risk_override', ${JSON.stringify(override)}::jsonb)`,
    })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        eq(changeRequests.headCommitSha, override.head_sha),
      ),
    )
    .returning();
  return row ?? null;
}
