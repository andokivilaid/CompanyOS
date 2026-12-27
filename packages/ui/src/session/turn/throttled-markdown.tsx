'use client';

/** Moved verbatim from session-chat.tsx so turn components can import it. */

import { memo, useMemo } from 'react';

import { openGenuiFence, separateGenuiClosers, type OpenGenuiFence } from '../../markdown/code/genui-fence';
import { UnifiedMarkdown } from '../../markdown/unified-markdown';
import { stripKortixSystemTags } from '../../internal/lib/utils/kortix-system-tags';

import { useStreamingCadence } from './streaming-cadence';
import { unwrapWorkflowResultBlocks } from '../tool/tools/workflow-result-text';

function trimIncompleteTableRow(text: string): string {
  // Fast path: no pipe at all → nothing to trim
  if (!text.includes('|')) return text;

  const lines = text.split('\n');
  // Walk backwards and remove incomplete table lines from the end.
  // A table row must start AND end with `|` to be considered complete.
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    const trimmed = last.trim();
    // Empty trailing line — stop
    if (trimmed === '') break;
    // A complete table row/separator ends with `|`
    if (trimmed.startsWith('|') && !trimmed.endsWith('|')) {
      lines.pop();
    } else {
      break;
    }
  }
  return lines.join('\n');
}

/** Count lines starting with optional leading whitespace + `` ``` `` without allocating a split array. */
function countBacktickFenceLines(text: string, endExclusive = text.length): number {
  let count = 0;
  let pos = 0;
  while (pos < endExclusive) {
    let i = pos;
    while (i < endExclusive && (text[i] === ' ' || text[i] === '\t')) i++;
    if (
      i + 2 < endExclusive &&
      text[i] === '`' &&
      text[i + 1] === '`' &&
      text[i + 2] === '`'
    ) {
      count++;
    }
    const nl = text.indexOf('\n', pos);
    if (nl === -1 || nl >= endExclusive) break;
    pos = nl + 1;
  }
  return count;
}

/**
 * A fence opener still being written (`` ```openu ``) would render as an empty code card labelled
 * with half a language for a tick or two. While streaming, hold back a last line that opens a
 * fence until its newline arrives. A line that closes a fence is never held.
 */
export function holdBackFenceOpener(text: string): string {
  if (!text.includes('```')) return text;
  const start = text.lastIndexOf('\n') + 1;
  if (!text.slice(start).trimStart().startsWith('```')) return text;
  const fencesBefore = countBacktickFenceLines(text, start);
  return fencesBefore % 2 === 0 ? text.slice(0, start) : text;
}

/**
 * Closes an unterminated code fence so the rest of the stream renders as markdown. An open
 * generative UI fence stays open: `UnifiedMarkdown` reads it as the block still streaming and
 * closes it itself.
 */
export function closeUnterminatedCodeFence(text: string, hasOpenGenui?: boolean): string {
  if (!text || !text.includes('```')) return text;
  if (hasOpenGenui === undefined ? openGenuiFence(text) : hasOpenGenui) return text;
  const fenceCount = countBacktickFenceLines(text);
  if (fenceCount % 2 === 0) return text;
  return `${text}\n\n\`\`\``;
}

/**
 * A table is plain text until its separator row (`|---|`) arrives: a header
 * row on its own renders as a paragraph of pipes, then jumps into a table.
 * While streaming, a trailing header row (and a half-written separator) is
 * held back until the separator is complete, so the table appears as a table.
 */
export function holdBackTableHeader(text: string): string {
  if (!text.includes('|')) return text;
  const lines = text.split('\n');
  let end = lines.length;
  if (lines[end - 1]?.trim() === '') end--;
  const isRow = (line: string | undefined) => line?.trimStart().startsWith('|') ?? false;
  const last = lines[end - 1];
  if (!isRow(last)) return text;
  // `| a | b |` with no table line above it: a header still waiting for its separator.
  if (!isRow(lines[end - 2])) return lines.slice(0, end - 1).join('\n');
  // A separator still being written under a header that starts the table.
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').length;
  const header = lines[end - 2];
  const separatorDone = last.trim().endsWith('|') && cells(last) >= cells(header);
  if (/^\s*\|[\s|:-]*$/.test(last) && !isRow(lines[end - 3]) && !separatorDone) {
    return lines.slice(0, end - 2).join('\n');
  }
  return text;
}

function ThrottledMarkdownImpl({
  content,
  isStreaming,
  revealKey,
  response = false,
}: {
  content: string;
  isStreaming: boolean;
  /** `message_id:block_id` of a streaming segment, so a remount resumes its reveal (see `useStreamingCadence`). */
  revealKey?: string;
  /**
   * The turn's answer text. Settled, it renders as `SandboxUrlDetector` does (system tags stripped,
   * no table-row trim), so the transcript keeps this one component across the turn's end and the
   * generative UI blocks in it do not remount.
   */
  response?: boolean;
}) {
  // `useStreamingCadence` reveals the text at the speed it arrives instead of
  // one network chunk at a time. When the turn ends it drains the last of the
  // backlog and lets the last word fade in, and only then reports
  // `streaming: false`. The switch to the settled render therefore changes
  // nothing visible, and the settled render equals a non-streamed render.
  //
  // During streaming, only close unterminated code fences (safe — just
  // appends closing backticks) and hold back a table header until its
  // separator lands. Do NOT trim table rows — that strips real content
  // mid-stream and causes garbled text until completion.
  const { text: pacedText, streaming } = useStreamingCadence(content, isStreaming, revealKey);
  // A workflow runner's reply wraps its result in `<workflow_result>`: show the result, not the tag and its JSON.
  const pacedContent = useMemo(() => unwrapWorkflowResultBlocks(pacedText), [pacedText]);
  const { displayContent, genuiOpen } = useMemo((): {
    displayContent: string;
    genuiOpen: OpenGenuiFence | null | undefined;
  } => {
    if (!streaming) {
      const settled = response ? stripKortixSystemTags(pacedContent) : trimIncompleteTableRow(pacedContent);
      return { displayContent: settled, genuiOpen: undefined };
    }
    const held = holdBackFenceOpener(holdBackTableHeader(pacedContent));
    // Compute `openGenuiFence` once per tick and forward it to `UnifiedMarkdown`
    // so both components never scan the whole reply twice.
    const separated = /openui/i.test(held) ? separateGenuiClosers(held) : held;
    const openGenui = /openui/i.test(separated) ? openGenuiFence(separated) : null;
    const closed = closeUnterminatedCodeFence(separated, openGenui !== null);
    return { displayContent: closed, genuiOpen: openGenui };
  }, [pacedContent, streaming, response]);
  // Nothing revealed yet: render nothing rather than the empty-content notice.
  if (streaming && !displayContent) return null;
  // Session transcript assistant text: the one renderer (with SandboxUrlDetector) that opts in to generative UI.
  return (
    <UnifiedMarkdown
      content={displayContent}
      trust="agent"
      isStreaming={streaming}
      genui
      precomputedGenuiOpen={genuiOpen}
      lineBreaks="chat"
    />
  );
}

/**
 * Every prop is a primitive, so this memo bites immediately: a settled
 * segment never re-renders while another one streams. The streaming segment
 * is paced by `useStreamingCadence` above.
 */
export const ThrottledMarkdown = memo(ThrottledMarkdownImpl);
ThrottledMarkdown.displayName = 'ThrottledMarkdown';
