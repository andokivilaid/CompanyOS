import { IMESSAGE_COPY } from './copy';

/**
 * Plain text for a phone: a port of `markdownToPlainText`
 * (packages/ui/src/workspace/spaces/space-timeline.ts) with one change: a link
 * keeps its URL after its words, because a phone has no other way to open it.
 */
export function imessagePlainText(markdown: string): string {
  return withoutFences(markdown)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)\s]*)[^)]*\)/g, (_m, words: string, url: string) =>
      !url || words === url ? words : `${words} (${url})`,
    )
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=[^*\w]|$)/g, '$1$2')
    .replace(/^>\s?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Fenced code keeps its body and loses the fences and the info line. A split, not a regex: linear on unclosed fences. */
function withoutFences(markdown: string): string {
  const parts = markdown.split('```');
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i]!;
    const newline = body.indexOf('\n');
    if (i + 1 >= parts.length || newline === -1) out += '```' + body + (i + 1 < parts.length ? '```' + parts[i + 1] : '');
    else out += body.slice(newline + 1) + parts[i + 1];
  }
  return out;
}

/** Cut `text` into pieces of at most `max` chars at the widest boundary that fits: paragraph, then line, then word. */
function chunk(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    let cut = -1;
    for (const sep of ['\n\n', '\n', ' ']) {
      const at = window.lastIndexOf(sep);
      if (at > max / 4) {
        cut = at;
        break;
      }
    }
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Split an answer into texts of at most `maxChars` (default 2,000). More than
 * `maxMessages` (default 3): the first `maxMessages - 1` go, and the last text
 * points to the rest in Kortix.
 */
export function splitForImessage(
  text: string,
  opts: { maxChars?: number; maxMessages?: number; moreUrl: string },
): string[] {
  const maxChars = opts.maxChars ?? 2000;
  const maxMessages = Math.max(1, opts.maxMessages ?? 3);
  const chunks = chunk(text, maxChars);
  if (chunks.length <= maxMessages) return chunks;
  return [...chunks.slice(0, maxMessages - 1), IMESSAGE_COPY.more(opts.moreUrl)];
}
