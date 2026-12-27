/**
 * The agent's report of what a change request did: `metadata.outcome` on the
 * change request row. The agent writes it with `kortix cr open --summary
 * --changed --checked --preview-url` (POST) or a later PATCH. The Review
 * Center shows it as "Reported by the agent"; Kortix does not verify it.
 */
import { changeRequests } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';

export const OUTCOME_SUMMARY_MAX = 200;
export const OUTCOME_LIST_MAX_ITEMS = 8;
export const OUTCOME_LINE_MAX = 160;
export const OUTCOME_URL_MAX = 2048;
export const OUTCOME_OPTIONS_MAX = 3;
export const OUTCOME_OPTION_LABEL_MAX = 60;

/** A choice the agent offers the person (C6). At most one is recommended. */
export interface ChangeRequestOption {
  label: string;
  recommended?: boolean;
}

export interface ChangeRequestOutcome {
  summary?: string;
  changed?: string[];
  checked?: string[];
  preview_url?: string;
  options?: ChangeRequestOption[];
}

export type OutcomeParse =
  | { ok: true; outcome: ChangeRequestOutcome | null }
  | { ok: false; error: string; code: 'CR_OUTCOME_INVALID' };

function invalid(error: string): OutcomeParse {
  return { ok: false, error, code: 'CR_OUTCOME_INVALID' };
}

function parseLines(value: unknown, field: 'changed' | 'checked'): string[] | string {
  if (!Array.isArray(value)) return `outcome.${field} must be an array of strings`;
  if (value.length > OUTCOME_LIST_MAX_ITEMS) {
    return `outcome.${field} has ${value.length} lines; the limit is ${OUTCOME_LIST_MAX_ITEMS}`;
  }
  const lines: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return `outcome.${field} must be an array of strings`;
    const line = entry.trim();
    if (line.length > OUTCOME_LINE_MAX) {
      return `a line in outcome.${field} has ${line.length} characters; the limit is ${OUTCOME_LINE_MAX}`;
    }
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * The choices the agent offers: up to 3, each a label of 1 to 60 characters,
 * at most one `recommended`. Returns the error sentence on a bad shape.
 */
function parseOptions(value: unknown): ChangeRequestOption[] | string {
  if (!Array.isArray(value)) return 'outcome.options must be an array of { label, recommended? }';
  if (value.length > OUTCOME_OPTIONS_MAX) {
    return `outcome.options has ${value.length} choices; the limit is ${OUTCOME_OPTIONS_MAX}`;
  }
  const options: ChangeRequestOption[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return 'outcome.options must be an array of { label, recommended? }';
    }
    const { label, recommended } = entry as Record<string, unknown>;
    if (typeof label !== 'string' || !label.trim()) return 'every choice in outcome.options needs a label';
    const text = label.trim();
    if (text.length > OUTCOME_OPTION_LABEL_MAX) {
      return `a choice in outcome.options has ${text.length} characters; the limit is ${OUTCOME_OPTION_LABEL_MAX}`;
    }
    if (recommended !== undefined && recommended !== null && typeof recommended !== 'boolean') {
      return 'outcome.options[].recommended must be true or false';
    }
    options.push(recommended === true ? { label: text, recommended: true } : { label: text });
  }
  if (options.filter((option) => option.recommended).length > 1) {
    return 'outcome.options may mark at most one choice as recommended';
  }
  return options;
}

/**
 * Validate the `outcome` field of a change-request body. Absent or null means
 * "no outcome" (ok, null). Unknown keys are ignored so a newer client works
 * against this server. Empty strings and empty lines are dropped; a body whose
 * fields are all empty is also "no outcome".
 */
export function parseChangeRequestOutcome(raw: unknown): OutcomeParse {
  if (raw === undefined || raw === null) return { ok: true, outcome: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return invalid('outcome must be an object');
  const input = raw as Record<string, unknown>;
  const outcome: ChangeRequestOutcome = {};

  if (input.summary !== undefined && input.summary !== null) {
    if (typeof input.summary !== 'string') return invalid('outcome.summary must be a string');
    const summary = input.summary.trim();
    if (summary.length > OUTCOME_SUMMARY_MAX) {
      return invalid(`outcome.summary has ${summary.length} characters; the limit is ${OUTCOME_SUMMARY_MAX}`);
    }
    if (summary) outcome.summary = summary;
  }

  for (const field of ['changed', 'checked'] as const) {
    if (input[field] === undefined || input[field] === null) continue;
    const lines = parseLines(input[field], field);
    if (typeof lines === 'string') return invalid(lines);
    if (lines.length > 0) outcome[field] = lines;
  }

  if (input.preview_url !== undefined && input.preview_url !== null) {
    if (typeof input.preview_url !== 'string') return invalid('outcome.preview_url must be a string');
    const value = input.preview_url.trim();
    if (value) {
      if (value.length > OUTCOME_URL_MAX) return invalid(`outcome.preview_url is longer than ${OUTCOME_URL_MAX} characters`);
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        return invalid('outcome.preview_url must be an http or https URL');
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return invalid('outcome.preview_url must be an http or https URL');
      }
      outcome.preview_url = value;
    }
  }

  if (input.options !== undefined && input.options !== null) {
    const options = parseOptions(input.options);
    if (typeof options === 'string') return invalid(options);
    if (options.length > 0) outcome.options = options;
  }

  return { ok: true, outcome: Object.keys(outcome).length > 0 ? outcome : null };
}

/**
 * Merge `outcome` into `metadata.outcome` of an OPEN change request in one
 * statement; null when the row is gone or no longer open. Keys the patch
 * names replace the stored ones; other outcome keys and every other metadata
 * key (risk, revert, requested_changes) stay as they are, even when another
 * writer updates the row at the same time.
 */
export async function mergeChangeRequestOutcome(
  crId: string,
  projectId: string,
  outcome: ChangeRequestOutcome,
  extra: Partial<typeof changeRequests.$inferInsert> = {},
) {
  const patch = JSON.stringify(outcome);
  // SQL NULL, JSON null or a non-object reads as an empty object, so `||`
  // always merges two objects and never builds an array.
  const meta = sql`(case when jsonb_typeof(${changeRequests.metadata}) = 'object' then ${changeRequests.metadata} else '{}'::jsonb end)`;
  const stored = sql`(case when jsonb_typeof(${changeRequests.metadata} -> 'outcome') = 'object' then ${changeRequests.metadata} -> 'outcome' else '{}'::jsonb end)`;
  const [row] = await db
    .update(changeRequests)
    .set({
      ...extra,
      metadata: sql`${meta} || jsonb_build_object('outcome', ${stored} || ${patch}::jsonb)`,
      updatedAt: new Date(),
    })
    // Only an open change takes an edit: a merge or close between the
    // route's status check and this write leaves the row alone (null).
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
      ),
    )
    .returning();
  return row ?? null;
}
