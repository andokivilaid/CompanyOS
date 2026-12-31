/** The one markdown parser of the app's messages, and the plain text it yields for Find in chat. */
import { MarkdownIt, parser } from 'react-native-markdown-display';
import { isMathFenceLanguage, isMermaidCode, prepareMarkdownForMath } from '@kortix/shared';
import { genuiVersionOf } from '@kortix/sdk/genui/fence';

import { fenceCode, fenceLanguage } from '@/lib/markdown/fence';
import { foldDetails, parseDetails } from '@/lib/markdown/details-block';
import { inlineHtmlPlugin } from '@/lib/markdown/inline-html-plugin';
import { mathPlugin } from '@/lib/markdown/math-plugin';
import { isMarkdownSeparatorBlock, splitMarkdown } from '@/lib/markdown/split-blocks';
import { annotateText, findMatches } from '@/lib/markdown/text-marks';
import type { AstNode } from '@/components/markdown/markdown-table';

type Plugin = Parameters<ReturnType<typeof MarkdownIt>['use']>[0];

export const MARKDOWN_IT = MarkdownIt({ typographer: true })
  .use(mathPlugin as unknown as Plugin)
  .use(inlineHtmlPlugin as unknown as Plugin);

/** A fence that renders as a diagram, a formula or generated UI: it shows no text to match. */
function isDrawnFence(node: AstNode): boolean {
  if (node.type !== 'fence') return false;
  const language = fenceLanguage(node.sourceInfo);
  return (
    isMermaidCode(language, fenceCode(node.content)) || isMathFenceLanguage(language) || genuiVersionOf(language) !== null
  );
}

/** Stamps a parsed block's nodes with their place in its text (`text-marks.ts`). */
export function annotateBlock(nodes: readonly AstNode[]): string {
  return annotateText(nodes, isDrawnFence);
}

const TEXT_CACHE_LIMIT = 800;
const textCache = new Map<string, string>();

/** What a reader sees of one top-level block, exactly as its rendered nodes hold it. */
export function blockText(block: string): string {
  const cached = textCache.get(block);
  if (cached !== undefined) return cached;
  let text = '';
  if (!isMarkdownSeparatorBlock(block)) {
    (parser as unknown as (source: string, render: (nodes: AstNode[]) => unknown, md: unknown) => unknown)(
      prepareMarkdownForMath(block),
      (nodes) => {
        text = annotateBlock(nodes);
      },
      MARKDOWN_IT,
    );
  }
  textCache.set(block, text);
  if (textCache.size > TEXT_CACHE_LIMIT) textCache.delete(textCache.keys().next().value as string);
  return text;
}

/**
 * How deep `<details>` sections open as sections. A deeper one is drawn as
 * the markdown it is (`MarkdownBlocks` stops at the same depth): each level
 * re-reads its whole body, and thousands of levels recursed past the stack.
 */
export const MAX_DETAILS_DEPTH = 16;

/** The section a block opens, when it may open as one at `depth`. */
function detailsAt(block: string, depth: number) {
  return depth < MAX_DETAILS_DEPTH ? parseDetails(block) : null;
}

function topBlocks(markdown: string): string[] {
  return foldDetails(splitMarkdown(markdown.trimEnd()).blocks);
}

/** Matches in one block. A collapsible section counts its title, then its body. */
export function countBlockMatches(block: string, query: string, depth = 0): number {
  const details = detailsAt(block, depth);
  if (details) return findMatches(details.summary, query).length + countMarkdownMatches(details.body, query, depth + 1);
  return findMatches(blockText(block), query).length;
}

/** Matches in a whole message, in reading order. */
export function countMarkdownMatches(markdown: string, query: string, depth = 0): number {
  return topBlocks(markdown).reduce((sum, block) => sum + countBlockMatches(block, query, depth), 0);
}

/**
 * The texts `countMarkdownMatches` searches, in reading order, one block at a
 * time: a block's text, or a section's title and then its body's texts. A
 * match never spans two of them. Find in chat keeps these per message, so a
 * second query searches strings instead of parsing the markdown again, and
 * reading a 1 MB message gives the frame back between blocks.
 */
export function* eachMarkdownText(markdown: string, depth = 0): Generator<string, void, void> {
  for (const block of topBlocks(markdown)) {
    const details = detailsAt(block, depth);
    if (details) {
      yield details.summary;
      yield* eachMarkdownText(details.body, depth + 1);
    } else {
      yield blockText(block);
    }
  }
}

/** `eachMarkdownText`, all at once. */
export function markdownTexts(markdown: string): string[] {
  return Array.from(eachMarkdownText(markdown));
}
