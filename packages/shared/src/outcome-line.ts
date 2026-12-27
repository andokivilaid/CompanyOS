/**
 * Reads one line of an agent's "What changed" list as `path: description`.
 * Review on web (`@kortix/ui`) and on mobile draw these lines; both read them
 * here.
 *
 * A path is one token with a folder or an extension, optionally in backticks:
 * `reports/q3.pdf`, `index.html`. A short lead-in may come first ("New page
 * community/board.md: …"). A sentence with a word and a colon ("Note: …")
 * names no file.
 *
 * Linear in the line's length: the text comes from an agent, and the earlier
 * single regular expression backtracked polynomially on crafted lines
 * (CodeQL js/polynomial-redos).
 */

/** The file an outcome line names, and what the agent says about it. */
export interface OutcomeFileLine {
  path: string;
  description?: string;
}

const BULLET = /^[-*•]\s*/;
const EXTENSION = /^[A-Za-z][A-Za-z0-9]{0,7}$/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
const WHITESPACE = /\s/;
/** The longest lead-in before the path, in UTF-16 code units. */
const LEAD_MAX = 40;

/** The path a token names: a `/` with a character after it, or a name with an extension. */
function pathOf(token: string): string | null {
  let path = token;
  if (path.startsWith('`')) path = path.slice(1);
  if (path.endsWith('`')) path = path.slice(0, -1);
  if (!path || path.includes('`')) return null;
  const slash = path.indexOf('/');
  if (slash !== -1) return slash < path.length - 1 ? path : null;
  const dot = path.lastIndexOf('.');
  return dot > 0 && EXTENSION.test(path.slice(dot + 1)) ? path : null;
}

/** `text` (a trimmed line, maybe without its bullet) as lead, path and note; null when it names no file. */
function split(text: string): { lead?: string; path: string; note?: string } | null {
  const colon = text.indexOf(':');
  let note: string | undefined;
  if (colon !== -1) {
    // A colon must be followed by whitespace and a note on the same line.
    const rest = text.slice(colon + 1);
    const body = rest.trimStart();
    if (body.length === rest.length || !body || LINE_TERMINATOR.test(body)) return null;
    note = body;
  }
  const head = (colon === -1 ? text : text.slice(0, colon)).trimEnd();
  let start = head.length;
  while (start > 0 && !WHITESPACE.test(head.charAt(start - 1))) start -= 1;
  const path = pathOf(head.slice(start));
  if (!path) return null;
  const lead = head.slice(0, start).trimEnd();
  if (!lead) return start === 0 ? { path, note } : null;
  if (lead.length > LEAD_MAX || lead.includes('`')) return null;
  return { lead, path, note };
}

/**
 * Reads one "What changed" line as `path: description`. Null for a line that
 * names no file: it renders as plain text. A lead-in before the path stays in
 * the description.
 */
export function parseOutcomeLine(line: string): OutcomeFileLine | null {
  const trimmed = line.trim();
  const bullet = BULLET.exec(trimmed);
  // A bullet is read as a bullet first, and as part of the text when that
  // names no file ("-.md").
  const parts = (bullet ? split(trimmed.slice(bullet[0].length)) : null) ?? split(trimmed);
  if (!parts) return null;
  const { lead, path, note } = parts;
  // "Format script in package.json": with no note, the whole line says what
  // happened to the file.
  if (lead && !note) return { path, description: trimmed.replace(BULLET, '') };
  const description = [lead?.trim(), note?.trim()].filter(Boolean).join(' · ');
  return description ? { path, description } : { path };
}
