/**
 * `@` file references, OpenCode's picker (`component/prompt/autocomplete.tsx`):
 * typing `@` at the start of a word lists the session's files, ranked
 * (`createWorkspaceSearchClient`), and Tab or Enter puts `@path ` in the
 * draft. The files are the sandbox's: the agent opens `@src/app.ts` there.
 */

/** The `@word` the cursor is in, or null. */
export function mentionAt(text: string, cursor: number): { start: number; query: string } | null {
  const before = text.slice(0, cursor);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  return { start: cursor - match[2]!.length - 1, query: match[2]! };
}

/** The draft with the `@word` at `start` replaced by `@path ` and where the cursor goes. */
export function insertMention(
  text: string,
  mention: { start: number; query: string },
  path: string,
): { text: string; cursor: number } {
  const end = mention.start + 1 + mention.query.length;
  // A folder keeps the word open, so the list goes on inside it.
  const inserted = path.endsWith('/') ? `@${path}` : `@${path} `;
  const rest = text.slice(end).replace(/^ /, '');
  return { text: `${text.slice(0, mention.start)}${inserted}${rest}`, cursor: mention.start + inserted.length };
}
