/**
 * The markdown text node and the external-link opener, shared by every
 * markdown renderer module (KRTX-1292: moved out of `selectable-markdown.tsx`
 * so the table and selection-fallback renderers import them without a cycle
 * through the main module).
 */
import { Platform, Text as RNText, UIManager, type StyleProp, type TextProps, type TextStyle } from 'react-native';
import { UITextView } from 'react-native-uitextview';
import type { CodeLine } from '@/lib/highlight/shiki';

/**
 * The running iOS binary has `react-native-uitextview`'s native view. An OTA
 * update can reach a binary built before it: that binary renders plain `Text`
 * and keeps the double-tap selection sheet.
 */
export const IOS_TEXT_VIEW = Platform.OS === 'ios' && UIManager.hasViewManagerConfig('RNUITextView');

/**
 * Every text node of the markdown. On iOS it is a `UITextView`: the outermost
 * one is the selectable view, nested ones are its styled spans, so every text
 * rule must use this and never `RNText`. Elsewhere it is React Native's `Text`,
 * which reads `selectable` from the outermost node only.
 */
export function MarkdownText(props: TextProps) {
  return IOS_TEXT_VIEW ? <UITextView uiTextView {...props} /> : <RNText {...props} />;
}

/**
 * Highlighted code as one selectable text: the code block, its full-screen
 * sheet and the tool code card. On iOS a long press selects a range and the
 * handles extend it across lines; React Native's iOS `Text` copies only the
 * whole block (KRTX-5816). The children stay flat: a `UITextView` takes its
 * text only from its direct strings and spans, never from a fragment's strings.
 */
export function CodeText({ lines, style }: { lines: CodeLine[]; style: StyleProp<TextStyle> }) {
  return (
    <MarkdownText selectable style={style}>
      {lines.flatMap((line, lineIndex) => [
        lineIndex > 0 ? '\n' : null,
        ...line.map((token, tokenIndex) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Tokens have no IDs and carry no state; positions preserve repeated text and streaming updates.
          <MarkdownText key={`${lineIndex}:${tokenIndex}`} style={{ color: token.color }}>
            {token.content}
          </MarkdownText>
        )),
      ])}
    </MarkdownText>
  );
}
