/**
 * Why a person dismissed a change (review v2 C7).
 *
 * The close route takes an optional `reason` and `note`. They are stored with
 * the close in one statement: `metadata.dismissal = { reason, note, by, at }`.
 * Reopen removes it.
 */
export const DISMISS_REASONS = ['agent_could_merge', 'not_my_area', 'duplicate', 'not_wanted'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];
export const DISMISS_NOTE_MAX = 500;

export interface StoredDismissal {
  reason: DismissReason | null;
  note: string | null;
  by: string;
  at: string;
}

export type DismissInput = { ok: true; reason: DismissReason | null; note: string | null } | { ok: false; error: string };

/** Validate `{ reason?, note? }` of a dismiss. Pure. */
export function parseDismissInput(body: Record<string, unknown>): DismissInput {
  let reason: DismissReason | null = null;
  if (body.reason !== undefined && body.reason !== null) {
    if (!DISMISS_REASONS.includes(body.reason as DismissReason)) {
      return { ok: false, error: `\`reason\` must be one of ${DISMISS_REASONS.join(', ')}` };
    }
    reason = body.reason as DismissReason;
  }
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') return { ok: false, error: '`note` must be a string' };
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > DISMISS_NOTE_MAX) return { ok: false, error: `\`note\` has ${note.length} characters; the limit is ${DISMISS_NOTE_MAX}` };
  return { ok: true, reason, note: note || null };
}

/** The dismissal to store with a close, or null when the person gave neither a reason nor a note. Pure. */
export function dismissalOf(input: { reason: DismissReason | null; note: string | null }, by: string, now = new Date()): StoredDismissal | null {
  if (!input.reason && !input.note) return null;
  return { reason: input.reason, note: input.note, by, at: now.toISOString() };
}
