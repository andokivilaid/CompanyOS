import { splitMarkdownBlocks } from './split-blocks';

/** About one phone screen of prose: drawn at once when a long file opens. */
export const FIRST_CHUNK_CHARS = 2_000;
const CHUNK_CHARS = 6_000;

/**
 * Where a long markdown text may be cut so it can be drawn a part at a time:
 * offsets between whole blocks, the last one the full length. A 20 KB file
 * drawn in one go held the tap that opened it for about a second.
 */
export function markdownCuts(text: string): number[] {
  if (text.length <= FIRST_CHUNK_CHARS) return [text.length];
  const cuts: number[] = [];
  let end = 0;
  let start = 0;
  for (const block of splitMarkdownBlocks(text)) {
    // Blocks come without the blank lines between them, so each is found again in the text.
    const at = text.indexOf(block, end);
    if (at < 0) return [text.length];
    end = at + block.length;
    if (end - start < (cuts.length === 0 ? FIRST_CHUNK_CHARS : CHUNK_CHARS)) continue;
    cuts.push(end);
    start = end;
  }
  if (cuts[cuts.length - 1] !== text.length) cuts.push(text.length);
  return cuts;
}
