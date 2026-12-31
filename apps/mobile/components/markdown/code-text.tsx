import { useMemo } from 'react';
import { StyleSheet, type StyleProp, type TextStyle } from 'react-native';
import type { CodeLine } from '@/lib/highlight/shiki';

import { MarkdownText, PlainTextContext } from './markdown-text';
import { MarkedText, type TextPlace } from './marked-text';

interface MergedCodeRun {
  color: string;
  text: string;
}

/**
 * Coalesces consecutive syntax tokens that share the exact same color (folding
 * line breaks into the preceding run, since newlines carry no visible color)
 * so highlighted code spawns a fraction of the child spans / ShadowNodes.
 */
function mergeCodeLines(lines: CodeLine[]): MergedCodeRun[] {
  const runs: MergedCodeRun[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    if (lineIndex > 0) {
      if (runs.length > 0) {
        runs[runs.length - 1].text += '\n';
      } else {
        runs.push({ color: '', text: '\n' });
      }
    }
    const line = lines[lineIndex];
    for (let tokenIndex = 0; tokenIndex < line.length; tokenIndex++) {
      const token = line[tokenIndex];
      if (!token.content) continue;
      const last = runs[runs.length - 1];
      if (last && last.color === token.color) {
        last.text += token.content;
      } else if (last && last.color === '' && last.text.endsWith('\n')) {
        last.color = token.color;
        last.text += token.content;
      } else {
        runs.push({ color: token.color, text: token.content });
      }
    }
  }
  return runs;
}

/**
 * Highlighted code as one selectable text: the code block, its full-screen
 * sheet and the tool code card. On iOS a long press selects a range and the
 * handles extend it across lines; React Native's iOS `Text` copies only the
 * whole block (KRTX-5816). The children stay flat: a `UITextView` takes its
 * text only from its direct strings and spans, never from a fragment's strings.
 */
export function CodeText({
  lines,
  style,
  plain = false,
  place,
}: {
  lines: CodeLine[];
  style: StyleProp<TextStyle>;
  /** The fence is still open (`PlainTextContext`). */
  plain?: boolean;
  /** Where the code stands in its block. Omit: no fade, no find. */
  place?: TextPlace;
}) {
  const runs = useMemo(() => mergeCodeLines(lines), [lines]);
  const base = StyleSheet.flatten(style)?.color;
  let start = place?.textStart ?? 0;
  let fromEnd = place?.textFromEnd ?? 0;
  const placed = runs.map((run) => {
    const at = { textStart: start, textFromEnd: fromEnd };
    start += run.text.length;
    fromEnd -= run.text.length;
    return { ...run, place: at };
  });
  const text = (
    <MarkdownText selectable iosFallbackTextInput style={style}>
      {placed.map((run, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: Runs have no IDs and carry no state; positions preserve repeated text and streaming updates.
        <MarkedText key={index} text={run.text} place={run.place} marks={place ? undefined : null} style={{ color: run.color || base }} />
      ))}
    </MarkdownText>
  );
  return plain ? <PlainTextContext.Provider value={true}>{text}</PlainTextContext.Provider> : text;
}
