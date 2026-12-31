/**
 * A call's arguments as label and text, for the detail of a tool with no body of
 * its own (`components/session/tool/shared/detail-fallback.tsx`).
 */

/** Longer values are cut: this is a summary, not a file viewer. */
const MAX_VALUE = 2000;

export interface DetailField {
  label: string;
  value: string;
}

/** `filePath` / `file_path` → "File path". */
function fieldLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function fieldText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && Object.keys(value).length === 0) return '';
  return JSON.stringify(value, null, 2);
}

export function detailFields(input: Record<string, unknown>): DetailField[] {
  return Object.entries(input).flatMap(([key, raw]) => {
    const value = fieldText(raw);
    if (!value) return [];
    return [{ label: fieldLabel(key), value: value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value }];
  });
}
