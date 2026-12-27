/**
 * What a Review row says about a merged change whose merge was undone:
 * "Reverted". How a change was merged (by a person or by auto-merge) is the
 * change request's own outcome (`changeRequestOutcome`), read on its page.
 */

/** The `sessionUi.changeRequest` translator, typed loosely. */
type ChangeTranslator = (key: string, values?: Record<string, string | number>) => string;

/** The line for a merged change, or null for a plain merge. */
export function mergeNote(facts: { revertedAt?: string | null }, t: ChangeTranslator): string | null {
  return facts.revertedAt ? t('reverted') : null;
}

/**
 * Days after which the 7-day rule dismissed this change, or null when a person
 * dismissed it. `auto_dismissed` is optional: older servers do not send it.
 */
export function autoDismissedAfterDays(cr: { auto_dismissed?: { at?: string; after_days?: number } | null }): number | null {
  const days = cr.auto_dismissed?.after_days;
  return typeof days === 'number' && days > 0 ? days : null;
}
