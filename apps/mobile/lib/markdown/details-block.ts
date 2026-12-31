/**
 * `<details><summary>Title</summary> … </details>`: a collapsible section.
 * Its body is markdown with blank lines, so `splitMarkdown` cuts it into many
 * blocks; `foldDetails` puts one section back into one block. An unclosed
 * section (still streaming) runs to the end of the text.
 */

const OPEN_LINE = /(^|\n)[ \t]*<details(?:\s[^>]*)?>/i;
const TAG = /<(\/?)details(?:\s[^>]*)?>/gi;
const COMMENT_BLOCK = /^\s*<!--[\s\S]*?-->\s*$/;
const DETAILS = /^\s*<details(\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>([\s\S]*?)(?:<\/summary>|$))?/i;

/** Index after the `</details>` that closes the first `<details>`, or -1. */
function closingEnd(text: string): number {
  return scanTags(text, 0).end;
}

/**
 * The `<details>` tags of `text`, from an open depth of `depth`: where the
 * depth first returns to 0 (`end`, -1: it does not), and the depth after the
 * last tag. A tag never spans two blocks here, so a section that grows block
 * by block scans each block once.
 */
function scanTags(text: string, depth: number): { end: number; depth: number } {
  for (const tag of text.matchAll(TAG)) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0) return { end: tag.index + tag[0].length, depth };
  }
  return { end: -1, depth };
}

export function foldDetails(blocks: string[]): string[] {
  // Most messages hold no HTML: hand the same array back.
  if (!blocks.some((block) => block.includes('<'))) return blocks;
  const out: string[] = [];
  // A cursor and a carried rest, not `shift`/`unshift` on a copy: those are
  // O(blocks) each on Hermes, and a section re-scanned whole per added block.
  let next = 0;
  let carried: string | undefined;
  const take = (): string | undefined => {
    if (carried !== undefined) {
      const block = carried;
      carried = undefined;
      return block;
    }
    return next < blocks.length ? blocks[next++] : undefined;
  };
  for (let block = take(); block !== undefined; block = take()) {
    if (COMMENT_BLOCK.test(block)) continue;
    const open = OPEN_LINE.exec(block);
    if (!open || block.slice(0, open.index).includes('```')) {
      out.push(block);
      continue;
    }
    if (block.slice(0, open.index).trim()) out.push(block.slice(0, open.index));
    const first = block.slice(open.index).trimStart();
    const parts = [first];
    let scan = scanTags(first, 0);
    let end = scan.end;
    let offset = 0;
    while (end < 0) {
      const more = take();
      if (more === undefined) break;
      offset += parts[parts.length - 1].length + 2;
      parts.push(more);
      scan = scanTags(more, scan.depth);
      if (scan.end >= 0) end = offset + scan.end;
    }
    const section = parts.length === 1 ? first : parts.join('\n\n');
    out.push(end < 0 ? section : section.slice(0, end));
    if (end >= 0 && section.slice(end).trim()) carried = section.slice(end).trimStart();
  }
  return out;
}

export interface DetailsBlock {
  summary: string;
  body: string;
  /** `<details open>`. */
  open: boolean;
  /** The closing tag has arrived. */
  closed: boolean;
}

export function parseDetails(block: string): DetailsBlock | null {
  const head = DETAILS.exec(block);
  if (!head) return null;
  const inner = block.slice(head[0].length);
  const closed = closingEnd(block) >= 0;
  return {
    summary: (head[2] ?? '').trim() || 'Details',
    body: (closed ? inner.replace(/<\/details>\s*$/i, '') : inner.replace(/<\/?[a-z]*$/i, '')).trim(),
    open: /\bopen\b/i.test(head[1] ?? ''),
    closed,
  };
}
