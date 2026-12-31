/** Strip one trailing newline, as markdown-it's fence content always ends with one. */
export function fenceCode(content: unknown): string {
  const text = typeof content === 'string' ? content : '';
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

/** The first word of a fence info string (`ts title="x"` → `ts`). */
export function fenceLanguage(info: unknown): string {
  return typeof info === 'string' ? (info.trim().split(/\s+/)[0] ?? '') : '';
}
