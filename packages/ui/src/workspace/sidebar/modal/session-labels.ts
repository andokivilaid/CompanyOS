/** Mirrors `SessionLabelsSchema` in `@kortix/api-contract`: the server refuses anything else. */
export const MAX_SESSION_LABELS = 20;
export const MAX_SESSION_LABEL_LENGTH = 64;

/**
 * Internal system labels stored alongside user labels in `project_sessions.labels`.
 * Hidden from badges, filter menus, and the labels editor — preserved on save so
 * artifact history and agent-chat filtering keep working.
 */
export function isInternalSessionLabel(label: string): boolean {
  return label === 'agent-chat' || label.startsWith('artifact:');
}

/** Human-visible labels on a session (strips internal system keys). */
export function visibleSessionLabels(labels: readonly string[] | null | undefined): string[] {
  return (labels ?? []).filter((label) => !isInternalSessionLabel(label));
}

/** Human-readable display text for a session label (leaves normal phrases intact,
 *  turns raw kebab/snake slugs like `customer-support` into `Customer support`). */
export function formatSessionLabel(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '';
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(trimmed)) {
    const words = trimmed.split(/[-_]+/).join(' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return trimmed;
}

/** Add one typed label. A duplicate is a no-op; an empty draft changes nothing. */
export function addSessionLabel(
  labels: readonly string[],
  draft: string,
): { labels: string[] } | { problem: 'tooLong' | 'tooMany' } {
  const label = draft.trim();
  if (!label || labels.includes(label)) return { labels: [...labels] };
  if (label.length > MAX_SESSION_LABEL_LENGTH) return { problem: 'tooLong' };
  if (labels.length >= MAX_SESSION_LABELS) return { problem: 'tooMany' };
  return { labels: [...labels, label] };
}

export function sameLabels(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((label, i) => label === b[i]);
}
