type BlockToken = { type: string; map?: [number, number] | null };
type BlockParser = { parse: (source: string, env: object) => BlockToken[] };

/** A break the author asked for: two spaces or a backslash at the end, or `<br>`. */
const FORCED_BREAK = /(?: {2,}|\\|<br\s*\/?>)$/i;

/**
 * A markdown file is often wrapped by hand at some column. Markdown reads those
 * line ends as spaces; the message renderer keeps them, because in a chat they
 * are meant. This joins the lines of each paragraph of a file, and leaves code,
 * tables, quotes and forced breaks as they are.
 */
export function joinWrappedLines(markdown: string, md: BlockParser): string {
  const lines = markdown.split('\n');
  const tokens = md.parse(markdown, {});
  const joined = new Set<number>();
  let quotes = 0;
  for (const { type, map } of tokens) {
    if (type === 'blockquote_open') quotes += 1;
    else if (type === 'blockquote_close') quotes -= 1;
    else if (type === 'paragraph_open' && map && quotes === 0) {
      for (let line = map[0] + 1; line < map[1]; line++) if (!FORCED_BREAK.test(lines[line - 1])) joined.add(line);
    }
  }
  if (joined.size === 0) return markdown;
  const out: string[] = [];
  let paragraph: string[] = [];
  lines.forEach((line, i) => {
    if (joined.has(i)) {
      paragraph.push(line.trim());
      return;
    }
    if (i > 0) out.push(paragraph.join(' '));
    // A joined line follows: its space replaces this line's own.
    paragraph = [joined.has(i + 1) ? line.trimEnd() : line];
  });
  out.push(paragraph.join(' '));
  return out.join('\n');
}
